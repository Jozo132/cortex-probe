import { setTimeout as delay } from "node:timers/promises";
import { crc32 } from "../wire.js";
import { openSerial } from "../serial.js";

const prefix = Buffer.from([1, 0xe0, 0xfc]);
const reply = Buffer.from([4, 0x0e]);
const pageSize = 4096;

function words(...values) {
    const data = Buffer.alloc(values.length * 4);
    values.forEach((value, i) => data.writeUInt32LE(value, 4 * i));
    return data;
}

// One command at a time. Bound both the response and the amount of startup noise.
export class BekenRom {
    constructor(port) {
        this.port = port;
        this.buffer = Buffer.alloc(0);
        port.onData(data => {
            if (this.buffer.length + data.length > 8192) this.error = new Error("Excess ROM response");
            else this.buffer = Buffer.concat([this.buffer, data]);
        });
        port.onDisconnect(error => { this.error = error ?? new Error("Tunnel disconnected"); });
    }

    async exchange(op, data, size, { long = false, response = op, timeout = 1000 } = {}) {
        if (this.busy) throw new Error("ROM transaction already active");
        this.busy = true;
        try {
            this.buffer = Buffer.alloc(0);
            const header = long ? [255, 0xf4, data.length + 1, 0, op] : [data.length + 1, op];
            const expected = long ? [255, ...prefix, 0xf4, (size + 1) & 255, (size + 1) >> 8, response]
                                  : [size + 4, ...prefix, response];
            const start = Buffer.concat([reply, Buffer.from(expected)]);
            const packet = Buffer.concat([prefix, Buffer.from(header), data]);
            await this.port.write(packet);
            const deadline = performance.now() + timeout;
            do {
                if (this.error) throw this.error;
                const at = this.buffer.indexOf(start);
                if (at >= 0 && this.buffer.length >= at + start.length + size) {
                    return this.buffer.subarray(at + start.length, at + start.length + size);
                }
                await delay(1);
            } while (performance.now() < deadline);
            throw new Error("Beken ROM response timeout");
        } finally {
            this.busy = false;
        }
    }

    async link() {
        for (let i = 0; i < 100; i++) {
            try {
                const result = await this.exchange(0, Buffer.alloc(0), 1, {
                    response: 1, timeout: 6
                });
                if (result[0] === 0) return;
            } catch (error) {
                if (this.error || error.message !== "Beken ROM response timeout") throw error;
            }
        }
        throw new Error("Beken link failed");
    }

    async register(address) {
        if (!Number.isInteger(address) || address < 0 || address > 0xfffffffc || address % 4) {
            throw new RangeError("Expected aligned 32-bit register address");
        }
        const data = await this.exchange(3, words(address), 8);
        if (data.readUInt32LE() !== address) throw new Error("Register address mismatch");
        return data.readUInt32LE(4);
    }

    async identify() {
        const chipId = await this.register(0x800000);
        if (chipId !== 0x7231c) throw new Error("Expected BK7231N-compatible ROM");
        const id = await this.exchange(14, words(0x9f), 5, { long: true });
        if (id[0] !== 0 || id[2] === 0 || id[2] === 255 || id[4] < 20 || id[4] > 24) {
            throw new Error("Unrecognized JEDEC response");
        }
        this.flashBytes = 2 ** id[4];
        return { chipId, jedec: id.subarray(2).toString("hex"), flashBytes: this.flashBytes };
    }

    async sweepInputs(sample) {
        if (!this.flashBytes) throw new Error("Identify the target first");
        const results = [];
        for (const pin of [20, 21, 22, 23, 24, 26, 14, 15, 9, 8, 16, 17, 28, 6, 7, 0, 1]) {
            const address = 0x802800 + pin * 4;
            const original = (await this.register(address)) & ~1;
            if (![0x28, 0x68, 0x78].includes(original)) throw new Error("Unexpected downloader GPIO mode");
            const set = async mode => {
                const request = words(address, mode);
                const response = await this.exchange(1, request, 8);
                if (!response.equals(request) || ((await this.register(address)) & ~1) !== mode) {
                    throw new Error("GPIO mode readback failed");
                }
                await delay(3);
            };
            const readings = [];
            const levels = [];
            try {
                for (const mode of [0x2c, 0x3c, 0x2c, 0x3c]) {
                    await set(mode);
                    readings.push(await sample());
                    levels.push((await this.register(address)) & 1);
                }
            } finally { await set(original); }
            const [low, high, lowAgain, highAgain] = readings;
            const matches = (high & highAgain) & ~(low | lowAgain);
            results.push({ pin, readings, levels, matches, rising: high & ~low });
        }
        return results;
    }

    async readPage(address) {
        if (!this.flashBytes || !Number.isInteger(address) || address < 0 ||
            address % pageSize || address + pageSize > this.flashBytes) throw new RangeError("Invalid flash page");
        const data = await this.exchange(9, words(address), pageSize + 5, { long: true });
        if (data[0] !== 0 || data.readUInt32LE(1) !== address) throw new Error("Flash status or address mismatch");
        const page = data.subarray(5);
        const crc = await this.exchange(16, words(address, address + pageSize - 1), 4);
        if ((~crc.readUInt32LE() >>> 0) !== crc32(page)) throw new Error("Flash page CRC mismatch");
        return page;
    }
}

async function enterDownloader(probe, mask) {
    await probe.gpio.receive(mask);
    if (!((await probe.gpio.snapshot()) & mask)) throw new Error("CEN must idle high");
    await probe.gpio.driveBatch({ mask, dwellUs: 2000, values: [0, 0, 0, 0] });
    await probe.gpio.release();
    await probe.safety.release();
}

export async function withBekenRom(probe, tunnelPath, cen, operation) {
    const policy = await probe.system.getFixture();
    if (policy.protocol !== "disabled" || !policy.uart || policy.outputs || !Number.isInteger(cen) ||
        cen < 0 || cen > 15 || !policy.pinout?.pads[cen]) throw new Error("Expected a passive UART fixture with mapped CEN");
    const mask = 1 << cen;
    const status = await probe.gpio.status(cen);
    if (!status.level || status.outputEnabled || status.driver || status.observers) throw new Error("CEN unavailable");
    let port;
    let reset = false;
    await probe.system.setFixture({ ...policy, outputs: mask });
    try {
        let rom;
        for (let attempt = 0; attempt < 4; attempt++) {
            await probe.system.openHarnessGrant(mask, 3000);
            port = await openSerial(tunnelPath);
            rom = new BekenRom(port);
            reset = true;
            await enterDownloader(probe, mask);
            try {
                await rom.link();
                break;
            } catch (error) {
                if (error.message !== "Beken link failed" || attempt === 3) throw error;
                await port.close();
                port = undefined;
                await probe.safety.release();
            }
        }
        const identity = await rom.identify();
        return await operation(rom, identity);
    } finally {
        try {
            try {
                if (port) await port.close();
            } finally {
                await probe.safety.release();
                if (reset) {
                    await probe.system.openHarnessGrant(mask, 3000);
                    await enterDownloader(probe, mask);
                }
            }
        } finally {
            await probe.system.setFixture(policy);
        }
    }
}
