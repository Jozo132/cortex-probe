// @ts-check
"use strict";

const WORD_CSW = 0x23000052;
const HALFWORD_CSW = 0x23000051;
const ADIV6_WORD_CSW = 0x22000012;
const ADIV6_HALFWORD_CSW = 0x22000011;

class SwdTransferError extends Error {
    /** @param {string} message @param {number} status */
    constructor(message, status) { super(message); this.status = status; }
}

export class SwdMemory {
    /** @param {import('./index.js').CortexProbe} probe */
    constructor(probe) {
        this.probe = probe;
        this.lastKeepalive = 0;
        this.csw = 0;
        this.batchEnabled = false;
        this.recoveries = 0;
        this.readRetries = 0;
        this.clockHz = 0;
        this.clockReductions = 0;
        this.adaptiveClock = false;
        this.opened = false;
        this.debugPortId = undefined;
        this.accessPortId = undefined;
        this.swapped = false;
        this.swdV2 = false;
        this.targetsel = 0;
        this.adiv6 = false;
        this.apBase = 0;
        this.apSelectBase = 0;
        this.wordCsw = WORD_CSW;
        this.halfwordCsw = HALFWORD_CSW;
    }

    /** @param {{halfPeriodUs?: number, clockHz?: number, autoSwap?: boolean, swdV2?: boolean, targetsel?: number, apBase?: number}} [options] */
    async open({ halfPeriodUs, clockHz, autoSwap = false, swdV2 = false, targetsel = 0, apBase } = {}) {
        this.debugPortId = undefined;
        this.accessPortId = undefined;
        this.swapped = false;
        this.swdV2 = Boolean(swdV2 || targetsel);
        this.targetsel = targetsel >>> 0;
        this.adiv6 = false;
        this.apBase = 0;
        this.apSelectBase = 0;
        this.wordCsw = WORD_CSW;
        this.halfwordCsw = HALFWORD_CSW;
        const info = await this.probe.system.info();
        const capabilities = await this.probe.system.capabilities();
        if (!["blackpill-bluepill-profile-a", "blackpill-connected"].includes(info.profile) || capabilities.swd !== true) {
            throw new Error("A connected SWD probe is required");
        }
        if (autoSwap) {
            if (capabilities.autoSwap !== true) {
                throw new Error("Probe firmware does not support native RP2350 kernel auto-swap");
            }
            await this.probe.system.setAutoSwap(true);
        }
        this.batchEnabled = capabilities.swdBatch === true;
        if (halfPeriodUs !== undefined && (!Number.isInteger(halfPeriodUs) || halfPeriodUs < 1 || halfPeriodUs > 50)) {
            throw new RangeError("SWD half-period must be 1-50 microseconds");
        }
        if (clockHz !== undefined && (!Number.isInteger(clockHz) || clockHz < 1000 || clockHz > 5000000)) {
            throw new RangeError("PIO SWD clock must be 1000-5000000 Hz");
        }
        if (clockHz !== undefined && halfPeriodUs !== undefined) throw new RangeError("Select either SWD half-period or PIO clock");
        if (clockHz !== undefined && capabilities.swdPioClock !== true) throw new Error("Probe does not support configurable PIO SWD");
        this.adaptiveClock = capabilities.swdAdaptiveClock === true;
        this.clockHz = clockHz ?? Math.floor(500000 / (halfPeriodUs ?? 2));
        this.clockReductions = 0;
        const timeout = Buffer.alloc(clockHz !== undefined ? 12 : halfPeriodUs === undefined ? 4 : 8);
        timeout.writeUInt32LE(30000);
        if (halfPeriodUs !== undefined) timeout.writeUInt32LE(halfPeriodUs, 4);
        if (clockHz !== undefined) timeout.writeUInt32LE(clockHz, 8);
        await this.probe.request(0x0400, timeout);
        this.opened = true;
        try {
            this.lastKeepalive = performance.now();
            await this.selectLine();
            for (let attempt = 0; attempt < 2; attempt++) {
                let id;
                try { id = await this.rawTransfer(false, true, 0); }
                catch (error) {
                    await this.recover(error);
                    id = await this.rawTransfer(false, true, 0);
                }
                if (!id || id === 0xffffffff || !(id & 1) || (this.debugPortId !== undefined && id !== this.debugPortId))
                    throw new Error("Invalid or unstable SWD debug port ID");
                this.debugPortId = id;
            }
            if (autoSwap) {
                const status = await this.probe.system.getAutoSwap();
                this.swapped = status.swapped;
            }
            const dpVersion = (this.debugPortId >>> 12) & 0xf;
            this.adiv6 = dpVersion === 3;
            this.apBase = this.adiv6 ? ((apBase ?? 0x2000) >>> 0) : 0;
            this.apSelectBase = this.adiv6 ? ((this.apBase | 0xd00) >>> 0) : 0;
            this.wordCsw = this.adiv6 ? ADIV6_WORD_CSW : WORD_CSW;
            this.halfwordCsw = this.adiv6 ? ADIV6_HALFWORD_CSW : HALFWORD_CSW;
            await this.transfer(false, false, 0, 0x1e);
            if (this.adiv6) await this.transfer(false, false, 8, 0);
            await this.transfer(false, false, 4, 0x50000000);
            let powered = false;
            for (let attempt = 0; attempt < 20; attempt++) {
                if (((await this.transfer(false, true, 4)) & 0xa0000000) >>> 0 === 0xa0000000) {
                    powered = true;
                    break;
                }
            }
            if (!powered) throw new Error("SWD debug power-up did not complete");
            await this.transfer(false, false, 8, this.adiv6 ? ((this.apBase | 0xdf0) >>> 0) : 0xf0);
            await this.transfer(true, true, 12);
            this.accessPortId = await this.transfer(false, true, 12);
            const apType = this.accessPortId & 15;
            if (!this.accessPortId || this.accessPortId === 0xffffffff || (apType !== 1 && !(this.adiv6 && (apType === 8 || apType === 6))))
                throw new Error("Unsupported memory access port ID");
            if (this.adiv6 && apType === 6) {
                this.wordCsw = 0x80000002;
                this.halfwordCsw = 0x80000001;
            }
            await this.transfer(false, false, 8, this.apSelectBase);
        } catch (error) {
            try { await this.close(); }
            catch (cleanup) { throw new AggregateError([error, cleanup], "SWD open and release failed"); }
            throw error;
        }
    }

    async selectLine() {
        if (this.swdV2) {
            const payload = Buffer.alloc(4);
            payload.writeUInt32LE(this.targetsel >>> 0, 0);
            const selected = await this.probe.request(0x0401, payload);
            if (selected.length !== 5 || selected[0]) throw new Error("SWD v2 line selection failed");
            return;
        }
        const selected = await this.probe.request(0x0401);
        if (selected.length !== 5 || selected[0]) throw new Error("SWD line selection failed");
    }

    /** @param {boolean} ap @param {boolean} read @param {number} address @param {number} [value] */
    async transfer(ap, read, address, value = 0) {
        try {
            return await this.rawTransfer(ap, read, address, value);
        } catch (error) {
            this.csw = 0;
            if (error instanceof SwdTransferError && error.status === 8) throw error;
            try { await this.recover(error); }
            catch (recovery) { throw new AggregateError([error, recovery], "SWD transfer and resynchronization failed"); }
            throw error;
        }
    }

    /** @param {boolean} ap @param {boolean} read @param {number} address @param {number} [value] */
    async rawTransfer(ap, read, address, value = 0) {
        if (performance.now() - this.lastKeepalive > 10000) {
            await this.probe.safety.keepalive();
            this.lastKeepalive = performance.now();
        }
        const payload = Buffer.alloc(7);
        payload[0] = Number(ap); payload[1] = Number(read); payload[2] = address;
        payload.writeUInt32LE(value >>> 0, 3);
        const reply = await this.probe.request(0x0402, payload);
        if (reply.length !== 5) throw new Error("Invalid SWD transfer response");
        if (reply[0]) throw new SwdTransferError(`SWD transfer failed: ${reply[0]}`, reply[0]);
        return reply.readUInt32LE(1);
    }

    /** @param {unknown} [cause] */
    async recover(cause) {
        this.recoveries++;
        this.csw = 0;
        if (cause instanceof SwdTransferError && cause.status === 8) throw cause;
        let retry = cause;
        for (;;) {
            const shouldReduce = this.adaptiveClock && retry instanceof SwdTransferError && [1, 3, 4].includes(retry.status);
            if (shouldReduce) {
                if (this.clockReductions >= 5 || this.clockHz <= 1000) throw retry;
                const nextHz = Math.max(1000, Math.floor(this.clockHz * 0.8));
                const payload = Buffer.alloc(4);
                payload.writeUInt32LE(nextHz);
                await this.probe.request(0x0405, payload);
                this.clockHz = nextHz;
                this.clockReductions++;
            }
            await this.selectLine();
            try {
                const id = await this.rawTransfer(false, true, 0);
                if (!id || id === 0xffffffff || !(id & 1) || (this.debugPortId !== undefined && id !== this.debugPortId))
                    throw new Error("SWD debug port changed during recovery");
                break;
            } catch (error) {
                if (!shouldReduce || !(error instanceof SwdTransferError) || ![1, 3, 4].includes(error.status)) throw error;
                retry = error;
            }
        }
        await this.rawTransfer(false, false, 0, 0x1e);
        if (this.adiv6) await this.rawTransfer(false, false, 8, 0);
        await this.rawTransfer(false, false, 4, 0x50000000);
        await this.rawTransfer(false, false, 8, this.apSelectBase);
    }

    async stats() {
        const reply = await this.probe.request(0x0403);
        if (reply.length !== 32) throw new Error("Invalid SWD statistics response");
        return Object.fromEntries(["ok", "wait", "fault", "badAck", "parity", "io", "invalid", "denied"]
            .map((name, index) => [name, reply.readUInt32LE(index * 4)]));
    }

    /** @param {{ap:boolean,read:boolean,address:number,value?:number}[]} operations */
    async batch(operations) {
        if (!operations.length || operations.length > 16) throw new RangeError("SWD batch requires 1-16 transactions");
        if (performance.now() - this.lastKeepalive > 10000) {
            await this.probe.safety.keepalive();
            this.lastKeepalive = performance.now();
        }
        const payload = Buffer.alloc(1 + 7 * operations.length);
        payload[0] = operations.length;
        for (const [index, item] of operations.entries()) {
            const offset = 1 + 7 * index;
            payload[offset] = Number(item.ap); payload[offset + 1] = Number(item.read); payload[offset + 2] = item.address;
            payload.writeUInt32LE((item.value ?? 0) >>> 0, offset + 3);
        }
        try {
            const response = await this.probe.request(0x0404, payload);
            const count = response[0];
            if (!count || count > operations.length || response.length !== 1 + count * 5) throw new Error("Invalid SWD batch response");
            const results = [];
            for (let index = 0; index < count; index++) {
                const status = response[1 + 5 * index];
                if (status) throw new SwdTransferError(`SWD batch failed at transaction ${index}: ${status}`, status);
                results.push(response.readUInt32LE(2 + 5 * index));
            }
            if (count !== operations.length) throw new Error("Incomplete SWD batch response");
            return results;
        } catch (error) {
            this.csw = 0;
            if (error instanceof SwdTransferError && error.status === 8) throw error;
            try { await this.recover(error); }
            catch (recovery) { throw new AggregateError([error, recovery], "SWD batch and resynchronization failed"); }
            throw error;
        }
    }

    /** @param {number} value */
    async setCsw(value) {
        if (this.csw === value) return;
        await this.transfer(true, false, 0, value);
        await this.transfer(false, true, 12);
        this.csw = value;
    }

    /** @param {number} address @param {number} length */
    async readMemory(address, length) {
        if (!Number.isInteger(address) || address < 0 || address > 0xffffffff || address % 4 ||
            !Number.isInteger(length) || length < 4 || length > 131072 || length % 4 || address + length > 0x100000000) {
            throw new RangeError("Expected bounded word-aligned memory read");
        }
        const result = Buffer.alloc(length);
        for (let offset = 0; offset < length;) {
            const needsAddress = offset === 0 || ((address + offset) & 1023) === 0;
            let count = Math.min(length - offset, 1024 - ((address + offset) & 1023),
                this.batchEnabled ? (needsAddress ? 56 : 60) : length);
            const retryable = (address + offset >= 0x08000000 && address + offset + count <= 0x08020000) ||
                (address + offset >= 0x20000000 && address + offset + count <= 0x20005000) ||
                (address + offset === 0x4002200c && count === 4);
            for (let attempt = 0;; attempt++) {
                try {
                    await this.setCsw(this.wordCsw);
                    if (this.batchEnabled) {
                        const setAddress = needsAddress || attempt > 0;
                        const operations = [];
                        if (setAddress) operations.push({ ap: true, read: false, address: 4, value: address + offset });
                        for (let index = 0; index < count / 4; index++) operations.push({ ap: true, read: true, address: 12, value: 0 });
                        operations.push({ ap: false, read: true, address: 12, value: 0 });
                        const values = await this.batch(operations);
                        for (let index = 0; index < count / 4; index++) result.writeUInt32LE(values[index + (setAddress ? 2 : 1)], offset + index * 4);
                    } else {
                        await this.transfer(true, false, 4, address + offset);
                        await this.transfer(true, true, 12);
                        for (let index = 0; index < count / 4 - 1; index++) {
                            result.writeUInt32LE(await this.transfer(true, true, 12), offset + index * 4);
                        }
                        result.writeUInt32LE(await this.transfer(false, true, 12), offset + count - 4);
                    }
                    break;
                } catch (error) {
                    if (!retryable || attempt >= 2 || error instanceof AggregateError ||
                        (error instanceof SwdTransferError && error.status === 8)) throw error;
                    this.readRetries++;
                    if (this.batchEnabled) count = Math.min(count, 56);
                }
            }
            offset += count;
        }
        return result;
    }

    /** @param {number} address */
    async read32(address) { return (await this.readMemory(address, 4)).readUInt32LE(); }

    /** @param {number} address @param {number} value */
    async write32(address, value) {
        if (!Number.isInteger(address) || address < 0 || address > 0xfffffffc || address % 4 ||
            !Number.isInteger(value) || value < 0 || value > 0xffffffff) throw new RangeError("Invalid aligned word write");
        await this.setCsw(this.wordCsw);
        await this.transfer(true, false, 4, address);
        await this.transfer(true, false, 12, value);
        await this.transfer(false, true, 12);
    }

    /** @param {number} address @param {Buffer} data @param {{verify?:boolean,sramEnd?:number,allowMmio?:boolean}} [options] */
    async write32Block(address, data, { verify = true, sramEnd, allowMmio = false } = {}) {
        const limit = sramEnd ?? (this.adiv6 ? 0x20082000 : 0x20005000);
        const validRange = allowMmio
            ? (address >= 0x40000000 && address + data.length <= 0x60000000)
            : (address >= 0x20000000 && address + data.length <= limit);
        if (!Buffer.isBuffer(data) || !Number.isInteger(address) || !validRange ||
            address % 4 || data.length < 4 || data.length % 4) {
            throw new RangeError("Expected an aligned bounded SRAM block write");
        }
        const words = data.length / 4;
        let batches = 0;
        if (this.batchEnabled) {
            for (let offset = 0; offset < data.length;) {
                const setAddress = offset === 0 || ((address + offset) & 1023) === 0;
                const count = Math.min((data.length - offset) / 4, setAddress ? 14 : 15,
                    (1024 - ((address + offset) & 1023)) / 4);
                await this.setCsw(this.wordCsw);
                const operations = [];
                if (setAddress) operations.push({ ap: true, read: false, address: 4, value: address + offset });
                for (let index = 0; index < count; index++) {
                    operations.push({ ap: true, read: false, address: 12, value: data.readUInt32LE(offset + index * 4) });
                }
                operations.push({ ap: false, read: true, address: 12, value: 0 });
                await this.batch(operations);
                batches++;
                offset += count * 4;
            }
        } else {
            for (let offset = 0; offset < data.length; offset += 4) {
                await this.write32(address + offset, data.readUInt32LE(offset));
            }
        }
        if (verify && !(await this.readMemory(address, data.length)).equals(data)) {
            throw new Error("SWD SRAM block write verification failed");
        }
        return Object.freeze({ bytes: data.length, words, batches, batched: this.batchEnabled });
    }

    /** @param {number} address @param {number} value */
    async write16(address, value) {
        if (!Number.isInteger(address) || address < 0x08000000 || address > 0x0801fffe || address % 2 ||
            !Number.isInteger(value) || value < 0 || value > 0xffff) throw new RangeError("Invalid STM32 flash halfword write");
        await this.setCsw(HALFWORD_CSW);
        await this.transfer(true, false, 4, address);
        await this.transfer(true, false, 12, address & 2 ? value * 65536 : value);
        await this.transfer(false, true, 12);
    }

    async close() {
        if (!this.opened) return;
        await this.probe.safety.release();
        this.opened = false;
    }
}
