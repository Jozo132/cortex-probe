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
    if (data.length !== 3 || data[0] > 1 || (!data[0] && data.readUInt16LE(1) !== 0)) {
        throw new Error("Invalid N76E003 OCD state");
    }
    return data[0] ? { state: "halted", pc: data.readUInt16LE(1) } : { state: "running" };
}

const OCD_BYTE_REGISTERS = ["psw", "sp", "b", "acc", "dpl", "dph",
    "r0", "r1", "r2", "r3", "r4", "r5", "r6", "r7"];
const OCD_RAM_SPACES = ["DATA", "IDATA", "XDATA"];
const OCD_RAM_LIMITS = [128, 256, 768];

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
            address < 0 || count < 1 || address + count > OCD_RAM_LIMITS[index]) {
            throw new RangeError("Invalid N76E003 OCD RAM range");
        }
        const data = input ? undefined : Buffer.alloc(count);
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
