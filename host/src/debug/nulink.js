import { getDeviceList } from "usb";
import { setTimeout as delay } from "node:timers/promises";

const REPORT_SIZE = 64;
const TIMEOUT_MS = 750;
const BYTE_REGISTERS = ["psw", "sp", "b", "acc", "dpl", "dph",
    "r0", "r1", "r2", "r3", "r4", "r5", "r6", "r7"];
const REGISTER_SFRS = { psw: 0xd0, sp: 0x81, b: 0xf0, acc: 0xe0, dpl: 0x82, dph: 0x83 };
const MEMORY_SPACES = {
    CODE: [0, 18 * 1024, 0x80000000],
    DATA: [0, 128, 0x20000000],
    IDATA: [0, 256, 0x20000000],
    SFR: [128, 256, 0x20000000],
    XDATA: [0, 768, 0x40000000],
};

function transfer(endpoint, data) {
    return new Promise((resolve, reject) => {
        endpoint.transfer(data, (error, reply) => error ? reject(error) : resolve(reply));
    });
}

function release(iface) {
    return new Promise((resolve, reject) => {
        iface.release(true, error => error ? reject(error) : resolve());
    });
}

function words(values) {
    const data = Buffer.alloc(values.length * 4);
    values.forEach((value, index) => data.writeUInt32LE(value, index * 4));
    return data;
}

export function listNuLinkAdapters() {
    return getDeviceList().filter(({ deviceDescriptor }) =>
        deviceDescriptor.idVendor === 0x0416 && deviceDescriptor.idProduct === 0x511c);
}

class NuLink {
    #sequence = 0;
    #trace;
    #beforeReport;
    #input;
    #output;

    constructor(iface, { trace, beforeReport }) {
        this.#trace = trace;
        this.#beforeReport = beforeReport;
        this.#input = iface.endpoint(0x81);
        this.#output = iface.endpoint(0x02);
        this.#input.timeout = TIMEOUT_MS;
        this.#output.timeout = TIMEOUT_MS;
    }

    async exchange(payload, size, echo) {
        this.#sequence = (this.#sequence + 1) & 0x7f;
        const request = Buffer.alloc(REPORT_SIZE);
        request[0] = this.#sequence;
        request[1] = payload.length;
        payload.copy(request, 2);
        await this.#beforeReport?.({ opcode: payload[0], payload: Buffer.from(payload) });
        this.#record("out", request);
        await transfer(this.#output, request);
        const reply = await transfer(this.#input, REPORT_SIZE);
        this.#record("in", reply);
        if (reply.length < 2 || (reply[0] & 0x7f) !== this.#sequence ||
            reply[1] > reply.length - 2 || (size !== undefined && reply[1] !== size) ||
            (echo !== undefined && (reply[1] < 4 || reply.readUInt32LE(2) !== echo))) {
            throw new Error("Invalid Nu-Link response to opcode 0x" + payload[0].toString(16));
        }
        return reply.subarray(2, 2 + reply[1]);
    }

    #record(direction, report) {
        this.#trace?.({ direction, monotonicNs: process.hrtime.bigint().toString(), report: report.toString("hex") });
    }

    stopRecording() {
        this.#beforeReport = undefined;
        this.#trace = undefined;
    }

    control(reset, mode) {
        return this.exchange(words([0xe2, reset, mode, 0]), 4, 0xe2);
    }

    async identifyAdapter() {
        const request = Buffer.alloc(REPORT_SIZE - 2, 0xff);
        request.writeUInt16LE(6561, 4);
        const reply = await this.exchange(request);
        if (reply.length < 8) throw new Error("Truncated Nu-Link version response");
        return { firmware: reply.readUInt32LE(0), product: reply.readUInt32LE(4) };
    }

    async enterIcp() {
        // Select the 1T 8051 interface, 3.3 V I/O and external target power.
        await this.exchange(words([0xa2, 0, 0x800, 3300, 0, 2]), 12, 0xa2);
        await delay(50);
        await this.control(0, 5);
        await this.control(5, 5);
    }

    async identifyTarget() {
        const reply = await this.exchange(words([0xa3, 0]), 8, 0xa3);
        const part = reply.readUInt16LE(4);
        const company = reply[6];
        if (part !== 0x3650 || company !== 0xda) {
            throw new Error("Expected an N76E003; Nu-Link reported 0x" + reply.readUInt32LE(4).toString(16));
        }
        const configuration = await this.exchange(words([0xa1, 0x30000, 5]), 5);
        return {
            part, company, configuration,
            locked: !(configuration[0] & 2),
            ocdEnabled: !(configuration[0] & 16),
        };
    }
}

async function withTarget(options, callback) {
    const adapters = listNuLinkAdapters();
    if (adapters.length !== 1) throw new Error("Expected exactly one Nu-Link1 (0416:511c)");
    const [device] = adapters;
    device.open();
    try {
        const iface = device.interface(0);
        const detached = iface.isKernelDriverActive();
        if (detached) iface.detachKernelDriver();
        try {
            iface.claim();
            try {
                const link = new NuLink(iface, options);
                const adapter = await link.identifyAdapter();
                let mode = 5;
                try {
                    await link.enterIcp();
                    const target = { adapter, ...await link.identifyTarget() };
                    if (!callback) return target;
                    if (target.locked || !target.ocdEnabled) {
                        throw new Error("N76E003 OCD requires an unlocked target with OCDEN enabled");
                    }
                    await link.control(6, mode);
                    mode = 0;
                    await link.control(5, mode);
                    return await runWithDebugSession(link, target, callback);
                } catch (error) {
                    link.stopRecording();
                    throw error;
                } finally {
                    try { await link.control(6, mode); }
                    finally { await link.control(0, 4); }
                }
            } finally { await release(iface); }
        } finally { if (detached) iface.attachKernelDriver(); }
    } finally { device.close(); }
}

export function inspectNuLinkN76e003(options = {}) {
    return withTarget(options);
}

export function withNuLinkN76e003(callback, options = {}) {
    if (typeof callback !== "function") throw new TypeError("Expected Nu-Link session callback");
    return withTarget(options, callback);
}

async function runWithDebugSession(link, target, callback) {
    let active = true;
    let pending;
    const breakpoints = new Set();
    let breakpointsDirty = false;
    function run(operation) {
        if (!active) throw new Error("Nu-Link session has ended");
        if (pending) throw new Error("A Nu-Link command is already pending");
        pending = operation().finally(() => { pending = undefined; });
        return pending;
    }

    const command = (opcode, size) => link.exchange(words([opcode]), size, opcode);
    async function stoppedPc(opcode) {
        const reply = await command(opcode, 8);
        const pc = reply.readUInt32LE(4);
        if (pc > 0xffff) throw new Error("Invalid Nu-Link program counter");
        return pc;
    }

    async function state() {
        const reply = await link.exchange(words([0xd8]), 12);
        const flag = reply.readUInt32LE(8);
        if (flag > 3) throw new Error("Invalid Nu-Link execution state");
        if (flag !== 0) return { state: "running" };
        const pc = reply.readUInt32LE(4);
        if (pc > 0xffff) throw new Error("Invalid Nu-Link program counter");
        return { state: "halted", pc };
    }

    async function requireHalt() {
        const current = await state();
        if (current.state !== "halted") throw new Error("N76E003 must be halted");
        return current.pc;
    }

    async function readRegisters() {
        const pc = await requireHalt();
        const reply = await link.exchange(words([0xb0, 0, BYTE_REGISTERS.length]), 4 * BYTE_REGISTERS.length);
        const registers = Object.fromEntries(BYTE_REGISTERS.map((name, index) => {
            const value = reply.readUInt32LE(index * 4);
            if (value > 255) throw new Error("Invalid Nu-Link value for " + name);
            return [name, value];
        }));
        return { pc, ...registers };
    }

    async function transferMemory(space, address, count, input) {
        if (!Object.hasOwn(MEMORY_SPACES, space)) throw new RangeError("Invalid N76E003 memory space");
        const [start, limit, base] = MEMORY_SPACES[space];
        const ldrom = Math.min(7 - (target.configuration[1] & 7), 4) * 1024;
        const end = space === "CODE" ? limit - ldrom : limit;
        if (!Number.isInteger(address) || !Number.isInteger(count) || count < 1 ||
            address < start || address + count > end) throw new RangeError("Invalid N76E003 memory range");
        await requireHalt();
        const data = Buffer.alloc(count);
        for (let offset = 0; offset < count;) {
            const location = address + offset;
            const upperIdata = space === "IDATA" && location >= 128;
            const boundary = space === "IDATA" && !upperIdata ? 128 : end;
            const length = Math.min(input ? 48 : 60, count - offset, boundary - location);
            const wireAddress = (upperIdata ? 0x10000000 : base) + location;
            if (input) {
                const payload = Buffer.concat([words([0xbc, wireAddress, length]), input.subarray(offset, offset + length)]);
                await link.exchange(payload, 4, 0xbc);
            } else {
                const reply = await link.exchange(words([0xb7, wireAddress, length]), length);
                reply.copy(data, offset);
            }
            offset += length;
        }
        return data;
    }

    async function writeRegister(name, value) {
        if (!BYTE_REGISTERS.includes(name) || !Number.isInteger(value) || value < 0 || value > 255) {
            throw new RangeError("Invalid writable N76E003 byte register or value");
        }
        const byte = Buffer.of(value);
        if (Object.hasOwn(REGISTER_SFRS, name)) {
            await transferMemory("SFR", REGISTER_SFRS[name], 1, byte);
        } else {
            const [psw] = await transferMemory("SFR", REGISTER_SFRS.psw, 1);
            await transferMemory("DATA", (psw & 0x18) + Number(name[1]), 1, byte);
        }
    }

    async function setBreakpoint(address) {
        if (!Number.isInteger(address) || address < 0 || address >= MEMORY_SPACES.CODE[1]) {
            throw new RangeError("Invalid N76E003 breakpoint address");
        }
        if (breakpoints.has(address)) return;
        if (breakpoints.size === 8) throw new RangeError("All N76E003 breakpoint slots are in use");
        await requireHalt();
        breakpointsDirty = true;
        await link.exchange(words([0xc0, 1, address, breakpoints.size + 1]), 8, 0xc0);
        breakpoints.add(address);
    }

    async function clearBreakpoints() {
        await link.exchange(words([0xc1, 1, 0, 0]), 8, 0xc1);
        breakpoints.clear();
        breakpointsDirty = false;
    }

    async function removeBreakpoint(address) {
        if (!breakpoints.has(address)) return;
        await requireHalt();
        const retained = [...breakpoints].filter(existing => existing !== address);
        await clearBreakpoints();
        for (const existing of retained) await setBreakpoint(existing);
    }

    try {
        return await callback({
            ...target,
            architecture: "8051",
            halt: () => run(() => stoppedPc(0xd2)),
            step: () => run(() => stoppedPc(0xd1)),
            resume: () => run(async () => { await command(0xd3, 4); }),
            resetAndHalt: () => run(async () => {
                await link.control(3, 0);
                await link.control(0, 3);
                await link.control(5, 0);
                return stoppedPc(0xd2);
            }),
            state: () => run(state),
            readRegisters: () => run(readRegisters),
            writeRegister: (name, value) => run(() => writeRegister(name, value)),
            readMemory: (space, address, count) => run(() => transferMemory(space, address, count)),
            writeMemory: (space, address, input) => run(async () => {
                if (!Buffer.isBuffer(input) || space === "CODE") throw new RangeError("Expected bytes for writable N76E003 memory");
                await transferMemory(space, address, input.length, input);
            }),
            setBreakpoint: address => run(() => setBreakpoint(address)),
            removeBreakpoint: address => run(() => removeBreakpoint(address)),
        });
    } finally {
        active = false;
        try { await pending; }
        finally {
            if (breakpointsDirty) {
                await stoppedPc(0xd2);
                await clearBreakpoints();
                await command(0xd3, 4);
            }
        }
    }
}
