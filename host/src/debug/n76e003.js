import { inRange } from "./flash.js";

const SIZE = 18 * 1024;
const PAGE = 128;

export class N76e003Icp {
    id = "n76e003";
    architecture = "8051";
    canDebug = false;
    #open = true;

    static async open(probe) {
        const watchdog = Buffer.alloc(4);
        watchdog.writeUInt32LE(5000);
        const info = await probe.request(0x0430, watchdog);
        if (info.length !== 8 || info.readUInt16LE() !== 0x3650 || info[7] !== 0xda) {
            await probe.safety.release();
            throw new Error("Invalid N76E003 ICP identification");
        }
        return new N76e003Icp(probe, info);
    }

    constructor(probe, info) {
        this.probe = probe;
        this.part = info.readUInt16LE();
        this.company = info[7];
        this.configuration = Buffer.from(info.subarray(2, 7));
        this.locked = !(this.configuration[0] & 2);
        this.ocdEnabled = !(this.configuration[0] & 16);
        const ldrom = Math.min(7 - (this.configuration[1] & 7), 4) * 1024;
        this.flash = { start: 0, length: SIZE - ldrom, blockSize: PAGE };
        this.regions = { aprom: this.flash };
        if (ldrom) this.regions.ldrom = { start: this.flash.length, length: ldrom, blockSize: PAGE };
        this.memoryMap = [{ type: "flash", ...this.flash }];
        if (ldrom) this.memoryMap.push({ type: "flash", ...this.regions.ldrom });
        this.memory = { readMemory: (address, count) => this.readMemory(address, count) };
    }

    #check() {
        if (!this.#open) throw new Error("N76E003 ICP session released");
        if (this.locked) throw new Error("N76E003 flash is locked");
    }

    async readMemory(address, count) {
        this.#check();
        if (!inRange(address, count, 0, SIZE)) throw new RangeError("Invalid N76E003 flash range");
        const bytes = Buffer.alloc(count);
        for (let offset = 0; offset < count; offset += 256) {
            const payload = Buffer.alloc(4);
            const length = Math.min(count - offset, 256);
            payload.writeUInt16LE(address + offset);
            payload.writeUInt16LE(length, 2);
            const reply = await this.probe.request(0x0431, payload);
            if (reply.length !== length) throw new Error("Truncated ICP flash read");
            reply.copy(bytes, offset);
        }
        return bytes;
    }

    async program(pages, { signal } = {}) {
        this.#check();
        if (!pages.size) throw new RangeError("No N76E003 flash pages to program");
        for (const [address, data] of pages) {
            if (address % PAGE || !inRange(address, PAGE, 0, SIZE) || !Buffer.isBuffer(data) || data.length !== PAGE) {
                throw new RangeError("Invalid N76E003 flash page");
            }
        }
        for (const [address, data] of pages) {
            signal?.throwIfAborted();
            if ((await this.readMemory(address, PAGE)).equals(data)) continue;
            const payload = Buffer.alloc(PAGE + 2);
            payload.writeUInt16LE(address);
            if ((await this.probe.request(0x0432, payload.subarray(0, 2))).length) throw new Error("Invalid ICP erase reply");
            signal?.throwIfAborted();
            if (data.some(byte => byte !== 0xff)) {
                data.copy(payload, 2);
                if ((await this.probe.request(0x0433, payload)).length) throw new Error("Invalid ICP program reply");
            }
            if (!(await this.readMemory(address, PAGE)).equals(data)) {
                throw new Error("N76E003 readback mismatch at 0x" + address.toString(16));
            }
        }
    }

    async configure(bytes) {
        this.#check();
        if (!Buffer.isBuffer(bytes) || bytes.length !== 5) throw new RangeError("Expected five N76E003 CONFIG bytes");
        await this.probe.request(0x0434, bytes);
        this.#open = false;
    }

    async eraseAll() {
        if (!this.#open) throw new Error("N76E003 ICP session released");
        await this.probe.request(0x0435);
        this.#open = false;
        const target = await N76e003Icp.open(this.probe);
        try {
            if (!target.configuration.every(byte => byte === 0xff) ||
                !(await target.readMemory(0, SIZE)).every(byte => byte === 0xff)) {
                throw new Error("N76E003 chip erase verification failed");
            }
        } finally { await target.close(); }
    }

    async reset() { await this.close(); }

    async close() {
        if (!this.#open) return;
        this.#open = false;
        await this.probe.safety.release();
    }
}

function decodeOcdState(data) {
    if ((data.length !== 3 && data.length !== 4) || data[0] > 1 || (!data[0] && data.readUInt16LE(1) !== 0)) {
        throw new Error("Invalid N76E003 OCD state");
    }
    const cause = data.length === 4 ? data[3] : undefined;
    return data[0] ? { state: "halted", pc: data.readUInt16LE(1), ...(cause === undefined ? {} : { cause }) } : { state: "running" };
}

const OCD_BYTE_REGISTERS = ["psw", "sp", "b", "acc", "dpl", "dph",
    "r0", "r1", "r2", "r3", "r4", "r5", "r6", "r7"];
const OCD_RAM_SPACES = ["DATA", "IDATA", "XDATA", "SFR", "SFR1"];
const OCD_RAM_LIMITS = [128, 256, 768, 128, 128];

export async function openN76e003Ocd(probe, { watchdogMs = 5000 } = {}) {
    if (!Number.isInteger(watchdogMs) || watchdogMs < 500 || watchdogMs > 30000) {
        throw new RangeError("N76E003 OCD watchdog must be 500–30000 ms");
    }
    if (!(await probe.system.capabilities()).nuvotonOcd) {
        throw new Error("The current firmware and fixture do not support native N76E003 OCD");
    }
    const lease = Buffer.alloc(4);
    lease.writeUInt32LE(watchdogMs);
    const reply = await probe.request(0x0436, lease);
    try {
        if (decodeOcdState(reply).state !== "halted") throw new Error("N76E003 OCD attach did not halt the target");
    } catch (error) {
        await probe.safety.release();
        throw error;
    }

    let active = true;
    // Breakpoint enables persist in the target across OCD sessions: always start disarmed.
    const clear = Buffer.alloc(2);
    await probe.request(0x0441, clear);
    async function request(opcode, payload) {
        if (!active) throw new Error("N76E003 OCD session released");
        return probe.request(opcode, payload);
    }

    async function command(opcode) {
        return decodeOcdState(await request(opcode));
    }

    async function ram(space, address, count, input) {
        const index = OCD_RAM_SPACES.indexOf(space);
        if (index < 0 || !Number.isInteger(address) || !Number.isInteger(count) ||
            address < (index >= 3 ? 0x80 : 0) || count < 1 ||
            address + count > OCD_RAM_LIMITS[index] + (index >= 3 ? 0x80 : 0)) {
            throw new RangeError("Invalid N76E003 OCD RAM range");
        }
        const data = input ? undefined : Buffer.alloc(count);
        if (index >= 3) address -= 0x80;
        for (let offset = 0; offset < count; offset += 16) {
            const chunk = Math.min(16, count - offset);
            const header = Buffer.of(index, 0, 0, chunk);
            header.writeUInt16LE(address + offset, 1);
            const payload = input ? Buffer.concat([header, input.subarray(offset, offset + chunk)]) : header;
            const reply = await request(input ? 0x043d : 0x043c, payload);
            if (reply.length !== (input ? 0 : chunk)) throw new Error("Invalid N76E003 OCD RAM reply");
            if (data) reply.copy(data, offset);
        }
        return data;
    }

    return {
        architecture: "8051",
        state: () => command(0x0437),
        halt: () => command(0x0438),
        step: () => command(0x0439),
        resume: () => command(0x043a),
        async readRegisters() {
            const reply = await request(0x043b);
            if (reply.length !== 16) throw new Error("Invalid N76E003 OCD register reply");
            return { pc: reply.readUInt16LE(0),
                ...Object.fromEntries(OCD_BYTE_REGISTERS.map((name, i) => [name, reply[i + 2]])) };
        },
        async writeRegister(name, value) {
            const index = OCD_BYTE_REGISTERS.indexOf(name);
            if (index < 0 || !Number.isInteger(value) || value < 0 || value > 255) {
                throw new RangeError("Invalid writable N76E003 byte register or value");
            }
            if ((await request(0x043e, Buffer.of(index, value))).length) {
                throw new Error("Invalid N76E003 register write reply");
            }
        },
        async readCode(address, count) {
            if (!Number.isInteger(address) || !Number.isInteger(count) || address < 0 || count < 1 || address + count > SIZE) {
                throw new RangeError("Invalid N76E003 CODE range");
            }
            const data = Buffer.alloc(count);
            for (let offset = 0; offset < count; offset += 16) {
                const chunk = Math.min(16, count - offset);
                const payload = Buffer.alloc(4);
                payload.writeUInt16LE(address + offset);
                payload.writeUInt16LE(chunk, 2);
                const reply = await request(0x043f, payload);
                if (reply.length !== chunk) throw new Error("Invalid N76E003 OCD CODE reply");
                reply.copy(data, offset);
            }
            return data;
        },
        async installBreakpoint(slot, address, mask) {
            if (!Number.isInteger(slot) || slot < 0 || slot > 7 || !Number.isInteger(address) || address < 0 || address >= SIZE ||
                !Number.isInteger(mask) || mask < 0 || mask > 0xff) throw new RangeError("Invalid N76E003 breakpoint");
            const payload = Buffer.alloc(6);
            payload[0] = slot;
            payload.writeUInt16LE(address, 1);
            payload.writeUInt16LE(mask, 3);
            if ((await request(0x0440, payload)).length) throw new Error("Invalid N76E003 breakpoint reply");
        },
        async setBreakpointMask(mask) {
            if (!Number.isInteger(mask) || mask < 0 || mask > 0xff) throw new RangeError("Invalid N76E003 breakpoint mask");
            const payload = Buffer.alloc(2);
            payload.writeUInt16LE(mask);
            if ((await request(0x0441, payload)).length) throw new Error("Invalid N76E003 breakpoint mask reply");
        },
        async setPc(address) {
            if (!Number.isInteger(address) || address < 0 || address >= SIZE) throw new RangeError("Invalid N76E003 PC");
            const payload = Buffer.alloc(2);
            payload.writeUInt16LE(address);
            if ((await request(0x0442, payload)).length) throw new Error("Invalid N76E003 PC write reply");
        },
        readMemory: (space, address, count) => ram(space, address, count),
        async writeMemory(space, address, bytes) {
            if (!Buffer.isBuffer(bytes)) throw new TypeError("Expected N76E003 RAM bytes");
            await ram(space, address, bytes.length, bytes);
        },
        async close() {
            if (!active) return;
            active = false;
            await probe.safety.release();
        },
    };
}

const N76E003_REGISTERS = [
    { name: "pc", size: 16, type: "code_ptr" },
    { name: "psw", size: 8 },
    { name: "sp", size: 8, type: "data_ptr" },
    { name: "b", size: 8 },
    { name: "acc", size: 8 },
    { name: "dpl", size: 8 },
    { name: "dph", size: 8 },
    ...Array.from({ length: 8 }, (_, index) => ({ name: `r${index}`, size: 8 })),
];

const N76E003_RAM_REGIONS = [
    { space: "DATA", start: 0x10000, length: 128 },
    { space: "IDATA", start: 0x10100, length: 256 },
    { space: "XDATA", start: 0x20000, length: 768 },
];

export class N76e003Debug {
    id = "n76e003";
    architecture = "8051";
    feature = "org.gnu.gdb.mcs51.cpu";
    registers = N76E003_REGISTERS;
    canDebug = true;
    #ocd = null;
    #open = true;
    #slots = new Array(8);

    static async open(probe) {
        const icp = await N76e003Icp.open(probe);
        const target = new N76e003Debug(probe, icp);
        await icp.close();
        return target;
    }

    constructor(probe, icp) {
        this.probe = probe;
        this.part = icp.part;
        this.company = icp.company;
        this.configuration = Buffer.from(icp.configuration);
        this.locked = icp.locked;
        this.ocdEnabled = icp.ocdEnabled;
        this.flash = icp.flash;
        this.regions = icp.regions;
        this.memoryMap = [
            ...icp.memoryMap,
            ...N76E003_RAM_REGIONS.map(({ start, length }) => ({ type: "ram", start, length })),
        ];
        this.memory = { readMemory: (address, count) => this.readMemory(address, count) };
    }

    #checkOpen() {
        if (!this.#open) throw new Error("N76E003 debug session released");
    }

    async #ensureOcd() {
        this.#checkOpen();
        if (this.locked) throw new Error("N76E003 flash is locked");
        if (!this.ocdEnabled) throw new Error("N76E003 OCD is disabled in CONFIG0");
        if (!this.#ocd) this.#ocd = await openN76e003Ocd(this.probe, { watchdogMs: 30000 });
        return this.#ocd;
    }

    async #releaseOcd() {
        if (!this.#ocd) return;
        const ocd = this.#ocd;
        this.#ocd = null;
        // Hardware breakpoints do not persist across an OCD session or reset.
        this.#slots = new Array(8);
        await ocd.close();
    }

    async #withIcp(fn) {
        this.#checkOpen();
        await this.#releaseOcd();
        const icp = await N76e003Icp.open(this.probe);
        try {
            return await fn(icp);
        } finally {
            await icp.close();
        }
    }

    async isHalted() {
        return (await (await this.#ensureOcd()).state()).state === "halted";
    }

    async keepalive() {
        this.#checkOpen();
        await this.probe.safety.keepalive();
    }

    async halt() { await (await this.#ensureOcd()).halt(); }

    async #pc() {
        const state = await (await this.#ensureOcd()).state();
        if (state.state !== "halted") throw new Error("N76E003 must be halted");
        return state.pc;
    }

    async #applyBreakpoints(suspend = false) {
        const ocd = await this.#ensureOcd();
        let mask = 0;
        this.#slots.forEach((slot, index) => { if (slot?.enabled && !suspend) mask |= 1 << index; });
        await ocd.setBreakpointMask(mask);
    }

    /** Executes one instruction without triggering a breakpoint at the current PC. */
    async step() {
        const ocd = await this.#ensureOcd();
        if (this.#slots.some(slot => slot?.enabled)) await this.#applyBreakpoints(true);
        try { return await ocd.step(); }
        finally { if (this.#slots.some(slot => slot?.enabled)) await this.#applyBreakpoints(); }
    }

    /** Resumes. A breakpoint at the current PC is stepped over first so it does not retrigger. */
    async resume() {
        const ocd = await this.#ensureOcd();
        const pc = await this.#pc();
        if (this.#slots.some(slot => slot?.enabled && slot.address === pc)) {
            const stepped = await this.step();
            if (this.#slots.some(slot => slot?.enabled && slot.address === stepped.pc)) return stepped;
        }
        return ocd.resume();
    }

    async waitForHalt(timeoutMs = 5000) {
        const ocd = await this.#ensureOcd();
        const deadline = Date.now() + timeoutMs;
        for (;;) {
            const state = await ocd.state();
            if (state.state === "halted") return this.stopReason(state.pc);
            if (Date.now() > deadline) return { reason: "timeout" };
            await this.keepalive();
            await new Promise(resolve => setTimeout(resolve, 5));
        }
    }

    stopReason(pc) {
        const slot = this.#slots.findIndex(entry => entry?.enabled && entry.address === pc);
        return slot >= 0 ? { reason: "breakpoint", slot, pc } : { reason: "halt", pc };
    }

    // Hardware breakpoints use the eight native slots. No software breakpoint is ever substituted.
    async setBreakpoint(address, kind = 2, { temporary = false } = {}) {
        if (!Number.isInteger(address) || address < 0 || address >= this.flash.length) throw new RangeError("Invalid N76E003 breakpoint address");
        const ocd = await this.#ensureOcd();
        await this.#pc();
        let index = this.#slots.findIndex(slot => slot?.address === address);
        if (index < 0) {
            index = this.#slots.findIndex(slot => !slot);
            if (index < 0) throw new RangeError("All eight N76E003 hardware breakpoint slots are in use");
            this.#slots[index] = { address, enabled: true, temporary };
            try { await ocd.installBreakpoint(index, address, this.#mask()); }
            catch (error) { this.#slots[index] = undefined; throw error; }
        } else {
            this.#slots[index].enabled = true;
            await this.#applyBreakpoints();
        }
        return index;
    }

    #mask() { return this.#slots.reduce((mask, slot, index) => mask | (slot?.enabled ? 1 << index : 0), 0); }

    async removeBreakpoint(address) {
        const index = this.#slots.findIndex(slot => slot?.address === address);
        if (index < 0) return;
        this.#slots[index] = undefined;
        await this.#applyBreakpoints();
    }

    async clearBreakpoints() {
        this.#slots = new Array(8);
        if (this.#ocd) await this.#applyBreakpoints();
    }

    async setBreakpointEnabled(address, enabled) {
        const slot = this.#slots.find(entry => entry?.address === address);
        if (!slot) throw new RangeError("No N76E003 breakpoint at that address");
        slot.enabled = Boolean(enabled);
        await this.#applyBreakpoints();
    }

    breakpoints() { return this.#slots.map((slot, index) => slot && { slot: index, ...slot }).filter(Boolean); }

    async runTo(address, timeoutMs = 5000) {
        const existing = this.#slots.some(slot => slot?.address === address);
        await this.setBreakpoint(address, 2, { temporary: !existing });
        try {
            await this.resume();
            return await this.waitForHalt(timeoutMs);
        } finally {
            if (!existing) await this.removeBreakpoint(address);
        }
    }

    async #instruction() {
        const pc = await this.#pc();
        const [opcode] = await (await this.#ensureOcd()).readCode(pc, 1);
        return { pc, opcode };
    }

    async stepOver() {
        const { pc, opcode } = await this.#instruction();
        const length = opcode === 0x12 ? 3 : (opcode & 0x1f) === 0x11 ? 2 : 0;
        if (!length) return { ...(await this.step()), reason: "step" };
        return this.runTo(pc + length);
    }

    async stepOut(maxSteps = 10000) {
        for (let count = 0; count < maxSteps; count++) {
            const { opcode } = await this.#instruction();
            if (opcode === 0x22 || opcode === 0x32) { await this.step(); return this.stopReason(await this.#pc()); }
            await this.stepOver();
        }
        throw new Error("N76E003 step-out limit reached");
    }

    async readRegister(index) {
        const reg = this.registers[index];
        if (!reg) return null;
        const regs = await (await this.#ensureOcd()).readRegisters();
        return regs[reg.name];
    }

    async writeRegister(index, value) {
        const reg = this.registers[index];
        if (!reg) throw new RangeError("Unknown N76E003 register");
        if (!Number.isInteger(value) || value < 0 || value >= 2 ** reg.size) throw new RangeError("Invalid N76E003 register value");
        const ocd = await this.#ensureOcd();
        if (reg.name === "pc") {
            if (value >= this.flash.length) throw new RangeError("Invalid N76E003 PC");
            await ocd.setPc(value);
        } else await ocd.writeRegister(reg.name, value);
    }

    /** Applies a complete register image atomically: every value is validated before any write, PSW first, PC last. */
    async writeRegisters(values) {
        const entries = Object.entries(values);
        for (const [name, value] of entries) {
            const reg = this.registers.find(entry => entry.name === name);
            if (!reg || !Number.isInteger(value) || value < 0 || value >= 2 ** reg.size || (name === "pc" && value >= this.flash.length)) {
                throw new RangeError("Invalid N76E003 register write for " + name);
            }
        }
        const order = ["psw", "sp", "b", "acc", "dpl", "dph", "r0", "r1", "r2", "r3", "r4", "r5", "r6", "r7", "pc"];
        for (const name of order) if (name in values) await this.writeRegister(this.registers.findIndex(entry => entry.name === name), values[name]);
    }

    async readMemory(address, count) {
        if (inRange(address, count, 0, this.flash.length)) return (await this.#ensureOcd()).readCode(address, count);
        if (inRange(address, count, 0, SIZE)) throw new RangeError("N76E003 LDROM and Data Flash are not mapped into OCD CODE space; use readFlashIcp()");
        for (const region of N76E003_RAM_REGIONS) {
            if (inRange(address, count, region.start, region.length)) {
                return (await this.#ensureOcd()).readMemory(region.space, address - region.start, count);
            }
        }
        throw new RangeError("Invalid N76E003 memory range");
    }

    async readFlashIcp(address, count) {
        return this.#withIcp(icp => icp.readMemory(address, count));
    }

    async readSfr(address, { page = 0 } = {}) {
        return (await (await this.#ensureOcd()).readMemory(page ? "SFR1" : "SFR", address, 1))[0];
    }

    async writeSfr(address, value, { page = 0 } = {}) {
        await (await this.#ensureOcd()).writeMemory(page ? "SFR1" : "SFR", address, Buffer.of(value));
    }

    /** Bit-addressable DATA 0x20–0x2F and SFR bits (byte address divisible by eight). */
    async #bitLocation(bit) {
        if (!Number.isInteger(bit) || bit < 0 || bit > 0xff) throw new RangeError("Invalid N76E003 bit address");
        return bit < 0x80 ? { space: "DATA", address: 0x20 + (bit >> 3), mask: 1 << (bit & 7) }
                          : { space: "SFR", address: bit & 0xf8, mask: 1 << (bit & 7) };
    }

    async readBit(bit) {
        const { space, address, mask } = await this.#bitLocation(bit);
        return Boolean(((await (await this.#ensureOcd()).readMemory(space, address, 1))[0]) & mask);
    }

    async writeBit(bit, value) {
        const { space, address, mask } = await this.#bitLocation(bit);
        const ocd = await this.#ensureOcd();
        const [current] = await ocd.readMemory(space, address, 1);
        await ocd.writeMemory(space, address, Buffer.of(value ? current | mask : current & ~mask));
    }

    async writeMemory(address, bytes) {
        for (const region of N76E003_RAM_REGIONS) {
            if (inRange(address, bytes.length, region.start, region.length)) {
                await (await this.#ensureOcd()).writeMemory(region.space, address - region.start, bytes);
                return;
            }
        }
        throw new RangeError("Invalid N76E003 writable RAM range");
    }

    async program(pages, options) {
        await this.#withIcp(icp => icp.program(pages, options));
    }

    async configure(bytes) {
        await this.#withIcp(icp => icp.configure(bytes));
    }

    async eraseAll() {
        await this.#withIcp(icp => icp.eraseAll());
    }

    async reset({ halt = false } = {}) {
        await this.#releaseOcd();
        await this.probe.safety.observe(5000);
        try {
            await this.probe.gpio.resetNuvoton();
        } finally {
            await this.probe.safety.release();
        }
        if (halt) await this.#ensureOcd();
    }

    async close() {
        if (!this.#open) return;
        this.#open = false;
        await this.#releaseOcd();
    }
}
