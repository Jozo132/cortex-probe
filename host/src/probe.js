// @ts-check
"use strict";

import { EventEmitter } from "events";
import { Buffer } from "buffer";
import { Decoder, encode, MAX_PAYLOAD, crc32 } from "./wire.js";
import { parseMacroV3 } from "./macro-v3.js";
import { modules } from "./modules.js";
import { centerSequence } from "./center-sequence.js";

/** @typedef {{write(data: Uint8Array): Promise<void>, onData(fn: (data: Uint8Array) => void): void,
 * onDisconnect(fn: (error?: Error) => void): void, close(): Promise<void>}} Transport */
/** @typedef {{resolve: (data: Buffer) => void, reject: (error: Error) => void, command: number}} Pending */

/** @param {number} id */
function stimulusId(id) {
    if (!Number.isInteger(id) || id < 1 || id > 0xffffffff) throw new RangeError("Invalid stimulus job ID");
    const data = Buffer.alloc(4);
    data.writeUInt32LE(id);
    return data;
}

/** @param {Buffer} data */
function stimulusStatus(data) {
    if (data.length !== 4 || data.readUInt16LE(0) > 1 || data.readUInt16LE(2) > 5) {
        throw new Error("Invalid stimulus status reply");
    }
    return { running: Boolean(data.readUInt16LE(0)), result: data.readUInt16LE(2) };
}

/** @param {number} id @param {number} [length] */
function macroRunId(id, length = 4) {
    if (!Number.isInteger(id) || id < 1 || id > 0xffffffff) throw new RangeError("Invalid macro run ID");
    const data = Buffer.alloc(length);
    data.writeUInt32LE(id);
    return data;
}

/** @param {number} value */
function macroWord(value) {
    if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) throw new RangeError("Invalid macro word");
    return value;
}

/** @typedef {{ channels: number, checks: {kind: 'identity'|'input'|'protection', channels: number, address: number, mask: number, expected: number}[] }} ReceiverPolicy */
/** @param {ReceiverPolicy | null} policy */
function encodeReceiverPolicy(policy) {
    if (policy === null) return Buffer.alloc(0);
    const kinds = { identity: 0, input: 1, protection: 2 };
    const uint32 = value => Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
    if (!policy || !Number.isInteger(policy.channels) || policy.channels < 1 || policy.channels > 0x3ffff ||
        !Array.isArray(policy.checks) || !policy.checks.length || policy.checks.length > 48) {
        throw new RangeError("Invalid receiver policy");
    }
    let inputs = 0, protection = 0, identity = false;
    const wide = policy.channels > 0xffff;
    const header = wide ? 6 : 4, stride = 16;
    const data = Buffer.alloc(header + stride * policy.checks.length);
    data[0] = wide ? 2 : 1;
    data[1] = policy.checks.length;
    if (wide) data.writeUInt32LE(policy.channels, 2);
    else data.writeUInt16LE(policy.channels, 2);
    policy.checks.forEach((check, index) => {
        if (!check || !Object.hasOwn(kinds, check.kind) || !uint32(check.address) || (check.address & 3) ||
            !uint32(check.mask) || !check.mask || !uint32(check.expected) ||
            ((check.expected & ~check.mask) >>> 0) || !Number.isInteger(check.channels) ||
            check.channels < 0 || check.channels > 0x3ffff || (check.channels & ~policy.channels)) {
            throw new RangeError("Invalid receiver policy check");
        }
        if (check.kind === "identity" && !check.channels) identity = true;
        else if (check.kind === "input" && check.channels) inputs |= check.channels;
        else if (check.kind === "protection" && check.channels) protection |= check.channels;
        else throw new RangeError("Invalid receiver policy check scope");
        const offset = header + stride * index;
        data.writeUInt32LE(check.address, offset);
        data.writeUInt32LE(check.mask, offset + 4);
        data.writeUInt32LE(check.expected, offset + 8);
        if (wide) data.writeUIntLE(check.channels, offset + 12, 3);
        else data.writeUInt16LE(check.channels, offset + 12);
        data[offset + (wide ? 15 : 14)] = kinds[check.kind];
    });
    if (!identity || inputs !== policy.channels || protection !== policy.channels) {
        throw new RangeError("Receiver policy must cover identity, inputs and protection");
    }
    return data;
}

/** @param {Buffer} data */
function decodeReceiverPolicy(data) {
    if (!data.length) return null;
    const wide = data[0] === 2;
    const header = wide ? 6 : 4, stride = 16;
    if (data.length < header || (!wide && data[0] !== 1) || !data[1] || data[1] > 48 || data.length !== header + stride * data[1]) {
        throw new Error("Invalid receiver policy reply");
    }
    const kinds = ["identity", "input", "protection"];
    const checks = Array.from({ length: data[1] }, (_, index) => {
        const offset = header + stride * index;
        if (data[offset + (wide ? 15 : 14)] > 2 || (!wide && data[offset + 15])) throw new Error("Invalid receiver policy reply");
        return { kind: kinds[data[offset + (wide ? 15 : 14)]], channels: wide ? data.readUIntLE(offset + 12, 3) : data.readUInt16LE(offset + 12),
            address: data.readUInt32LE(offset), mask: data.readUInt32LE(offset + 4), expected: data.readUInt32LE(offset + 8) };
    });
    return { channels: wide ? data.readUInt32LE(2) : data.readUInt16LE(2), checks };
}

/** @typedef {{name: string, pads: number[]}} FixturePinout */
/** @typedef {{protocol: "arm" | "wch-swio" | "disabled" | "nuvoton-icp" | "wch-rvswd" | "jtag", interfaces: ("master" | "cmsis-dap" | "ardulink" | "jtag")[],
 * jtag?: {tms: number, tck: number, tdi: number, tdo: number},
 * dataPin?: number | null, clockPin?: number | null, resetPin?: number | null, pinout?: FixturePinout | null,
 * outputs?: number, receiverPolicy?: ReceiverPolicy | null, uart?: {tx: number, rx: number} | null}} FixturePolicy */
const fixtureProtocols = /** @type {const} */ (["arm", "wch-swio", "disabled", "nuvoton-icp", "wch-rvswd", "jtag"]);
const fixtureInterfaces = /** @type {const} */ (["master", "cmsis-dap", "ardulink", "jtag"]);

/** @param {FixturePolicy} fixture */
function encodeFixture(fixture) {
    const { protocol, interfaces, dataPin = null, clockPin = null, resetPin = null, pinout = null,
        outputs = 0, receiverPolicy = null, uart = null } = fixture;
    const mode = fixtureProtocols.indexOf(protocol);
    const icp = protocol === "nuvoton-icp";
    const jtag = fixture.jtag;
    const validPin = pin => Number.isInteger(pin) && pin >= 0 && pin <= 17;
    if (protocol === "jtag" ? !jtag || uart || dataPin !== null || clockPin !== null ||
        ![jtag.tms, jtag.tck, jtag.tdi, jtag.tdo].every(validPin) ||
        new Set([jtag.tms, jtag.tck, jtag.tdi, jtag.tdo]).size !== 4 : jtag != null) {
        throw new RangeError("Invalid JTAG fixture");
    }
    if (mode < 0 || !Array.isArray(interfaces) || new Set(interfaces).size !== interfaces.length ||
        interfaces.some(name => !fixtureInterfaces.includes(name)) ||
        [dataPin, clockPin].some(pin => pin !== null && !validPin(pin)) ||
        (icp ? !validPin(resetPin) || !validPin(dataPin) || !validPin(clockPin) ||
            new Set([resetPin, dataPin, clockPin]).size !== 3 : resetPin !== null) ||
        (uart !== null && (!validPin(uart.tx) || !validPin(uart.rx))) ||
        !Number.isInteger(outputs) || outputs < 0 || outputs > 0x3ffff) throw new RangeError("Invalid fixture policy");
    const policy = encodeReceiverPolicy(receiverPolicy);
    const map = pinout ? encodePinout(pinout) : Buffer.alloc(64);
    const wide = icp || jtag || protocol === "wch-rvswd" || uart !== null || map.length === 68 || outputs > 0xffff || policy[0] === 2;
    const header = wide ? 80 : 72;
    const data = Buffer.alloc(header + policy.length);
    data[0] = wide ? 2 : 1;
    data[1] = mode;
    for (const name of interfaces) data[2] |= 1 << fixtureInterfaces.indexOf(name);
    data[3] = dataPin ?? 255;
    data[4] = clockPin ?? 255;
    if (wide) {
        data[5] = uart?.tx ?? 255;
        data[6] = uart?.rx ?? 255;
        if (jtag) data.set([jtag.tms, jtag.tck, jtag.tdi, jtag.tdo], 3);
        if (icp) data[7] = resetPin;
        data.writeUInt32LE(outputs, 8);
        map.copy(data, 12);
    } else {
        data.writeUInt16LE(outputs, 6);
        map.copy(data, 8);
    }
    policy.copy(data, header);
    return data;
}

/** @param {Buffer} data */
function decodeFixture(data) {
    const wide = data[0] === 2;
    const header = wide ? 80 : 72, map = wide ? 12 : 8;
    const icp = fixtureProtocols[data[1]] === "nuvoton-icp";
    const jtag = fixtureProtocols[data[1]] === "jtag";
    if (data.length < header || (!wide && data[0] !== 1) ||
        data[1] >= fixtureProtocols.length || (data[2] & 0xf0) ||
        (jtag && (!wide || data.subarray(3, 7).some(pin => pin > 17) || new Set(data.subarray(3, 7)).size !== 4)) ||
        (icp ? !wide || data[7] > 17 : data[wide ? 7 : 5])) {
        throw new Error("Invalid fixture policy reply");
    }
    const pinout = data[map] ? decodePinout(data.subarray(map, header)) : null;
    if (pinout && wide && !pinout.pads[16] && !pinout.pads[17]) pinout.pads.length = 16;
    return { protocol: fixtureProtocols[data[1]],
        interfaces: fixtureInterfaces.filter((_, index) => data[2] & (1 << index)),
        dataPin: jtag || data[3] === 255 ? null : data[3], clockPin: jtag || data[4] === 255 ? null : data[4],
        ...(jtag ? { jtag: { tms: data[3], tck: data[4], tdi: data[5], tdo: data[6] } } : {}),
        ...(icp ? { resetPin: data[7] } : {}),
        outputs: wide ? data.readUInt32LE(8) : data.readUInt16LE(6),
        pinout, receiverPolicy: decodeReceiverPolicy(data.subarray(header)),
        ...(wide && !jtag && data[5] !== 255 ? { uart: { tx: data[5], rx: data[6] } } : {}) };
}

/** @param {FixturePinout} pinout */
function encodePinout({ name, pads }) {
    if (!/^[a-z0-9-]{1,31}$/.test(name) || !Array.isArray(pads) || ![16, 18].includes(pads.length) ||
        Array.from(pads).some(pad => !Number.isInteger(pad) || pad < 0 || pad > 65535)) {
        throw new RangeError("Invalid runtime pinout name or package pin IDs");
    }
    const data = Buffer.alloc(32 + 2 * pads.length);
    data.write(name, "ascii");
    pads.forEach((pad, pin) => data.writeUInt16LE(pad, 32 + 2 * pin));
    return data;
}

/** @param {Buffer} data */
function decodePinout(data) {
    if (![64, 68].includes(data.length)) throw new Error("Invalid runtime pinout reply");
    return { name: data.subarray(0, 32).toString("ascii").replace(/\0+$/, ""),
        pads: Array.from({ length: (data.length - 32) / 2 }, (_, pin) => data.readUInt16LE(32 + 2 * pin)) };
}

/** @param {number} address */
function swioAddress(address) {
    if (!Number.isInteger(address) || address < 0 || address > 0x7f) {
        throw new RangeError("SWIO register address must be in 0x00–0x7f");
    }
    return address;
}

/** @param {number} kind @param {string} name @param {number} [length] */
function benchRecord(kind, name, length = 20) {
    if ((kind !== 1 && kind !== 2) || typeof name !== "string" || !/^[a-zA-Z0-9_-]{1,15}$/.test(name))
        throw new RangeError("Invalid bench record identity");
    const data = Buffer.alloc(length);
    data.writeUInt32LE(kind, 0);
    data.write(name, 4, 16, "ascii");
    return data;
}

export const stepDirQuadrature = Object.freeze({
    ports: Object.freeze({ step: "digital-in", direction: "digital-in", a: "digital-out", b: "digital-out" }),
    connection: Object.freeze({ from: "decoder.steps", to: "generator.steps", type: "signed-step" })
});

/** @typedef {{step: number, direction: number, a: number, b: number}} MotionPins */
/** @typedef {{bindings: MotionPins, initialAB: number, setupTicks: number, holdTicks: number,
 * responseTicks: number, spacingTicks: number}} MotionConfig */
/** @typedef {{periodTicks: number, activeTicks: number, direction: boolean}} PwmParameters */
/** @typedef {{bindings: {pwm: number, direction: number}, pwmActiveHigh?: boolean, directionActiveHigh?: boolean,
 * output?: PwmParameters}} PwmConfig */
/** @typedef {{high: number, low: number, highActiveHigh?: boolean, lowActiveHigh?: boolean}} BridgeBinding */
/** @typedef {{phaseTicks: number, highTicks: number, lowToHighTicks: number, highToLowTicks: number}} BridgeParameters */
/** @typedef {{legs: BridgeBinding[], output?: {periodTicks: number, legs: BridgeParameters[]}}} BridgeConfig */

const motionStates = ["idle", "running", "stopped", "expired", "overrun", "release-fault", "macro-fault"];
const hilErrors = ["none", "acquire", "cutoff", "revoked", "sample", "module", "output-mask", "drive", "clock", "overrun", "timeout"];

/** @param {Buffer} data @param {number} offset @param {PwmParameters} parameters */
function encodePwm(data, offset, { periodTicks, activeTicks, direction }) {
    if (!Number.isInteger(periodTicks) || periodTicks < 2 || periodTicks > 62500 ||
        !Number.isInteger(activeTicks) || activeTicks < 0 || activeTicks > periodTicks || typeof direction !== "boolean" ||
        (activeTicks !== 0 && activeTicks !== periodTicks && (activeTicks < 2 || periodTicks - activeTicks < 2))) {
        throw new RangeError("Invalid DIR/PWM timing or direction");
    }
    data.writeUInt32LE(periodTicks, offset);
    data.writeUInt32LE(activeTicks, offset + 4);
    data[offset + 8] = Number(direction);
}

/** @param {number} handle @param {number} [size] */
function motionHandle(handle, size = 4) {
    if (!Number.isInteger(handle) || handle < 1 || handle > 0xffffffff) throw new RangeError("Invalid motion handle");
    const data = Buffer.alloc(size);
    data.writeUInt32LE(handle);
    return data;
}

export class ProbeError extends Error {
    /** @param {number} status @param {number} command */
    constructor(status, command) {
        super(`Probe rejected command 0x${command.toString(16)} (status ${status})`);
        this.status = status;
        this.command = command;
    }
}

export class CortexProbe extends EventEmitter {
    #lastId = 0;
    #closed = false;
    #ioCaptureActive = false;
    #decoder = new Decoder();
    /** @type {Map<number, Pending>} */
    #pending = new Map();

    /** @param {Transport} transport */
    constructor(transport) {
        super();
        this.transport = transport;
        transport.onData(data => this.#decoder.feed(data, packet => {
            if (this.#closed || packet.version !== 1) return;
            if (packet.flags === 4 && packet.command === 0x00f0 && packet.id === 0) {
                const { payload } = packet;
                const kind = payload[0];
                if (kind === 4 && payload.length === 15) {
                    this.emit("stimulusComplete", { id: payload.readUInt32LE(9), result: payload.readUInt16LE(13),
                        timestampUs: payload.readBigUInt64LE(1) });
                } else if (kind !== 4 && payload.length === 9) {
                    this.emit("event", { kind, timestampUs: payload.readBigUInt64LE(1) });
                }
                return;
            }
            const request = this.#pending.get(packet.id);
            if (!request || request.command !== packet.command) return;
            if (packet.flags === 1) {
                request.resolve(packet.payload);
            } else if (packet.flags === 3 && packet.payload.length === 2) {
                request.reject(new ProbeError(packet.payload.readUInt16LE(), packet.command));
            } else return;
            this.emit("response");
        }, () => this.emit("malformed")));
        transport.onDisconnect(error => this.#terminate(error ?? new Error("Probe disconnected")));
    }

    /** @param {Transport} transport */
    static async connectTransport(transport) {
        const probe = new this(transport);
        try {
            const reply = await probe.request(6, Buffer.from([1, 1]));
            if (reply.length !== 3 || reply[0] !== 1 || reply.readUInt16LE(1) !== 1024) {
                throw new Error("Unsupported Master protocol negotiation reply");
            }
            return probe;
        } catch (error) {
            await probe.close().catch(() => {});
            throw error;
        }
    }

    /** @param {Error} error */
    #terminate(error) {
        if (this.#closed) return;
        this.#closed = true;
        for (const pending of this.#pending.values()) pending.reject(error);
        this.emit("disconnect", error);
    }

    async close() {
        this.#terminate(new Error("Probe closed"));
        await this.transport.close();
    }

    swio = {
        /** @param {{watchdogMs?: number}} [options] */
        begin: async ({ watchdogMs = 1000 } = {}) => {
            if (!Number.isInteger(watchdogMs) || watchdogMs < 250 || watchdogMs > 30000) {
                throw new RangeError("SWIO watchdog must be in 250–30000 ms");
            }
            const data = Buffer.alloc(4);
            data.writeUInt32LE(watchdogMs);
            const reply = await this.request(0x0420, data);
            if (reply.length !== 12) throw new Error("Invalid SWIO begin reply");
            return { capability: reply.readUInt32LE(0), config: reply.readUInt32LE(4), dmstatus: reply.readUInt32LE(8) };
        },
        /** @param {number} address */
        read: async address => {
            const reply = await this.request(0x0421, Uint8Array.of(swioAddress(address)));
            if (reply.length !== 4) throw new Error("Invalid SWIO read reply");
            return reply.readUInt32LE(0);
        },
        /** @param {number} address @param {number} value */
        write: async (address, value) => {
            if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
                throw new RangeError("SWIO register value must be an unsigned 32-bit integer");
            }
            const data = Buffer.alloc(5);
            data[0] = swioAddress(address);
            data.writeUInt32LE(value, 1);
            const reply = await this.request(0x0421, data);
            if (reply.length !== 0) throw new Error("Invalid SWIO write reply");
        }
    };

    rvswd = {
        /** @param {{watchdogMs?: number}} [options] */
        begin: async ({ watchdogMs = 1000 } = {}) => {
            if (!Number.isInteger(watchdogMs) || watchdogMs < 250 || watchdogMs > 30000) {
                throw new RangeError("RVSWD watchdog must be in 250–30000 ms");
            }
            const data = Buffer.alloc(4);
            data.writeUInt32LE(watchdogMs);
            const reply = await this.request(0x0450, data);
            if (reply.length !== 12) throw new Error("Invalid RVSWD begin reply");
            return { dmstatus: reply.readUInt32LE(0), dmcontrol: reply.readUInt32LE(4), hartinfo: reply.readUInt32LE(8) };
        },
        /** @param {number} address */
        read: async address => {
            const reply = await this.request(0x0451, Uint8Array.of(swioAddress(address)));
            if (reply.length !== 4) throw new Error("Invalid RVSWD read reply");
            return reply.readUInt32LE(0);
        },
        /** @param {number} address @param {number} value */
        write: async (address, value) => {
            if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
                throw new RangeError("RVSWD register value must be an unsigned 32-bit integer");
            }
            const data = Buffer.alloc(5);
            data[0] = swioAddress(address);
            data.writeUInt32LE(value, 1);
            const reply = await this.request(0x0451, data);
            if (reply.length !== 0) throw new Error("Invalid RVSWD write reply");
        },
        /** @param {{address: number, write?: boolean, value?: number}[]} ops */
        batch: async ops => {
            const results = [];
            let i = 0;
            while (i < ops.length) {
                const chunks = [];
                let reqBytes = 0;
                let readCount = 0;
                while (i < ops.length) {
                    const op = ops[i];
                    const addr = swioAddress(op.address);
                    const isWrite = Boolean(op.write);
                    const need = isWrite ? 5 : 1;
                    if (reqBytes + need > 1000 || (!isWrite && (readCount + 1) * 4 > 1000)) break;
                    if (isWrite) {
                        const value = op.value >>> 0;
                        const buf = Buffer.alloc(5);
                        buf[0] = 0x80 | addr;
                        buf.writeUInt32LE(value, 1);
                        chunks.push(buf);
                    } else {
                        chunks.push(Buffer.from([addr]));
                        readCount++;
                    }
                    reqBytes += need;
                    i++;
                }
                const reply = await this.request(0x0452, Buffer.concat(chunks));
                if (reply.length !== readCount * 4) throw new Error("Invalid RVSWD batch reply");
                for (let r = 0; r < readCount; r++) results.push(reply.readUInt32LE(r * 4));
            }
            return results;
        }
    };

    /** @param {number} command @param {Uint8Array} [payload] @param {{timeoutMs?: number, signal?: AbortSignal}} [options]
     * @returns {Promise<Buffer>} */
    async request(command, payload = Buffer.alloc(0), { timeoutMs = 2000, signal } = {}) {
        if (this.#closed) throw new Error("Probe closed");
        signal?.throwIfAborted();
        if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 0x7fffffff) {
            throw new RangeError("Invalid request timeout");
        }
        if (this.#pending.size >= (command === 0x0803 ? 17 : 16)) throw new Error("Master request window is full");
        do this.#lastId = (this.#lastId + 1) >>> 0;
        while (!this.#lastId || this.#pending.has(this.#lastId));
        const id = this.#lastId;
        const frame = encode({ version: 1, flags: 0, command, id, payload });
        return new Promise((resolve, reject) => {
            const cleanup = () => {
                clearTimeout(timer);
                signal?.removeEventListener("abort", abort);
                this.#pending.delete(id);
            };
            /** @param {Error} error */
            const fail = error => { cleanup(); reject(error); };
            const abort = () => fail(signal?.reason ?? new Error("Request aborted"));
            const timer = setTimeout(() => fail(new Error(`Master request ${id} timed out`)), timeoutMs);
            this.#pending.set(id, { command, reject: fail, resolve: data => { cleanup(); resolve(data); } });
            signal?.addEventListener("abort", abort, { once: true });
            Promise.resolve().then(() => {
                if (this.#pending.has(id)) return this.transport.write(frame);
            }).catch(fail);
        });
    }

    system = {
        info: async () => JSON.parse((await this.request(1)).toString("utf8")),
        capabilities: async () => ({ stepDirQuadratureDiagnostics: false, stepDirQuadratureMacroGrant: false, nuvotonIcp: false, nuvotonOcd: false,
            ...JSON.parse((await this.request(2)).toString("utf8")) }),
        /** @param {FixturePinout} pinout */
        setPinout: async pinout => {
            await this.request(0x0120, encodePinout(pinout), { timeoutMs: 3000 });
        },
        getPinout: async () => {
            const data = await this.request(0x0121);
            if (!data.length) return null;
            return decodePinout(data);
        },
        /** @param {{ swdio: number, swclk: number, outputs?: number }} routes */
        setPinoutRoutes: async ({ swdio, swclk, outputs = 0 }) => {
            if (![swdio, swclk].every(pin => Number.isInteger(pin) && pin >= 0 && pin <= 17) || swdio === swclk ||
                !Number.isInteger(outputs) || outputs < 0 || outputs > 0x3ffff) throw new RangeError("Invalid runtime pin routes");
            const data = Buffer.alloc(outputs > 65535 ? 6 : 4);
            data[0] = swdio;
            data[1] = swclk;
            if (data.length === 6) data.writeUInt32LE(outputs, 2);
            else data.writeUInt16LE(outputs, 2);
            await this.request(0x0122, data, { timeoutMs: 3000 });
        },
        getPinoutRoutes: async () => {
            const data = await this.request(0x0123);
            if (![4, 6].includes(data.length)) throw new Error("Invalid runtime pin route reply");
            return { swdio: data[0], swclk: data[1], outputs: data.length === 6 ? data.readUInt32LE(2) : data.readUInt16LE(2) };
        },
        /** @param {ReceiverPolicy | null} policy */
        setReceiverPolicy: async policy => {
            await this.request(0x0124, encodeReceiverPolicy(policy), { timeoutMs: 3000 });
        },
        getReceiverPolicy: async () => decodeReceiverPolicy(await this.request(0x0125)),

        /** @param {FixturePolicy} fixture */
        setFixture: async fixture => {
            await this.request(0x0127, encodeFixture(fixture), { timeoutMs: 3000 });
        },
        openHarnessGrant: async (mask, watchdogMs = 5000) => {
            if (!Number.isInteger(mask) || mask < 1 || mask > 0x3ffff ||
                !Number.isInteger(watchdogMs) || watchdogMs < 250 || watchdogMs > 30000) {
                throw new RangeError("Invalid open-harness grant mask or watchdog");
            }
            const data = Buffer.alloc(8);
            data.writeUInt32LE(mask, 0);
            data.writeUInt32LE(watchdogMs, 4);
            await this.request(0x012a, data);
        },
        releaseHarnessGrant: async () => {
            await this.request(0x012a);
        },
        getFixture: async () => decodeFixture(await this.request(0x0128)),
        /** @param {boolean} enabled @param {{ swapUart?: boolean }} [options] */
        setAutoSwap: async (enabled, { swapUart = false } = {}) => {
            const payload = swapUart ? Buffer.from([enabled ? 1 : 0, 1]) : Buffer.from([enabled ? 1 : 0]);
            const reply = await this.request(0x0129, payload);
            if (reply.length !== 2) throw new Error("Invalid auto-swap reply");
            return { enabled: reply[0] !== 0, swapped: reply[1] !== 0 };
        },
        getAutoSwap: async () => {
            const reply = await this.request(0x0129);
            if (reply.length !== 2) throw new Error("Invalid auto-swap reply");
            return { enabled: reply[0] !== 0, swapped: reply[1] !== 0 };
        },
        reboot: async () => {
            await this.request(0x0a01, Buffer.alloc(0), { timeoutMs: 3000 });
        },
        /** @param {{ confirm: true }} options */
        enterBootsel: async options => {
            if (options?.confirm !== true) throw new Error("Explicit BOOTSEL confirmation is required");
            const reply = await this.request(0x0a00, Buffer.from("BOOTSEL", "ascii"), { timeoutMs: 3000 });
            if (reply.length !== 0) throw new Error("Invalid BOOTSEL acknowledgement");
        },
        selfTest: async () => { await this.request(3); },
        diagnostics: async () => {
            const data = await this.request(4);
            if (data.length !== 19) throw new Error("Invalid diagnostics reply");
            return { badFrames: data.readUInt32LE(0), requests: data.readUInt32LE(4),
                stops: data.readUInt32LE(8), expiries: data.readUInt32LE(12), mode: data[16],
                loopback: Boolean(data[17]), stopped: Boolean(data[18]) };
        },
        echo: /** @param {Buffer} payload */ payload => this.request(5, payload)
    };

    diagnostics = {
        cpuActivity: async () => {
            const data = await this.request(9);
            if (data.length !== 16) throw new Error("Invalid CPU activity report");
            return { timestampUs: data.readBigUInt64LE(), core0ServiceUs: data.readUInt32LE(8),
                core1ServiceUs: data.readUInt32LE(12) };
        },
        platform: async () => {
            const data = await this.request(8);
            if (data.length !== 28) throw new Error("Invalid platform report");
            return { systemHz: data.readUInt32LE(0), peripheralHz: data.readUInt32LE(4), usbHz: data.readUInt32LE(8),
                sramBytes: data.readUInt32LE(12), initializedAndZeroedBytes: data.readUInt32LE(16),
                sdkDmaMask: data.readUInt32LE(20), sdkPioStateMachineMask: data.readUInt32LE(24) };
        },
        selfTest: async () => {
            const identity = await this.system.info();
            if (!["blackpill-standalone", "blackpill-bluepill-profile-a", "blackpill-connected"]
                .includes(identity.profile)) {
                throw new Error("Unknown probe profile; internal diagnostics are disabled");
            }
            const connected = identity.profile !== "blackpill-standalone";
            const tests = ["GPIO register state", "SRAM patterns", "PIO execution", "DMA chain and raw IRQ flags",
                "Hardware alarm IRQ", "PWM controller", "UART internal loopback", "SPI internal loopback", "I2C configuration",
                ...Array.from({ length: 12 }, (_, instance) => `PIO${Math.floor(instance / 4)} SM${instance % 4}`),
                ...Array.from({ length: 16 }, (_, instance) => `DMA${instance} transfer and IRQ latency (us)`),
                "Hardware alarm IRQ retry 1", "Hardware alarm IRQ retry 2",
                ...Array.from({ length: 3 }, (_, instance) => `PIO${instance} all instruction words`),
                "Core 0/1 synchronization max RTT (us)",
                ...Array.from({ length: 12 }, (_, instance) => `PWM slice ${instance}`),
                "UART1 internal loopback", "SPI1 internal loopback", "I2C1 configuration", "Resource exhaustion and recovery",
                ...Array.from({ length: 8 }, (_, instance) => `Timer ${Math.floor(instance / 4)} alarm ${instance % 4} IRQ lateness (us)`),
                "Independent grouped PIO/DMA transfers", "PIO instruction exhaustion and recovery"];
            const results = [];
            for (const [id, name] of tests.entries()) {
                if (connected && id !== 0) {
                    results.push({ name, status: "protected", detail: 0, reason: "connected-target profile" });
                    continue;
                }
                const data = await this.request(7, Uint8Array.of(id));
                if (data.length !== 5 || data[0] > (id >= 59 && id <= 66 ? 4 : 3)) throw new Error(`Invalid internal result: ${name}`);
                results.push({ name, status: ["pass", "fail", "busy", "timeout", "protected"][data[0]], detail: data.readUInt32LE(1) });
            }
            return { electricalVerification: false, results };
        }
    };

    safety = {
        observe: async (watchdogMs = 5000) => {
            if (!Number.isInteger(watchdogMs) || watchdogMs < 250 || watchdogMs > 30000) {
                throw new RangeError("Observe watchdog must be 250-30000 ms");
            }
            const data = Buffer.alloc(5);
            data[0] = 1;
            data.writeUInt32LE(watchdogMs, 1);
            await this.request(0x0800, data);
        },
        keepalive: async () => { await this.request(0x0801); },
        release: async () => { await this.request(0x0802); },
        stop: async () => { await this.request(0x0803); },
        recover: async () => { await this.request(0x0804); }
    };

    stimulus = {
        /** @param {number} pin @param {number} durationMs */
        holdLow: async (pin, durationMs) => {
            if (!Number.isInteger(pin) || pin < 0 || pin > 15 ||
                !Number.isInteger(durationMs) || durationMs < 10 || durationMs > 6000)
                throw new RangeError("Invalid low hold pin or duration");
            const data = Buffer.alloc(4);
            data.writeUInt16LE(1 << pin);
            data.writeUInt16LE(durationMs, 2);
            const reply = await this.request(0x0615, data);
            if (reply.length !== 4 || !reply.readUInt32LE()) throw new Error("Invalid hold reply");
            return reply.readUInt32LE();
        },
        /** @param {{legs: {high: number, low: number}[], periodTicks: number, frames: number[][], deadTicks: number,
         * limits: Awaited<ReturnType<CortexProbe["stimulus"]["limits"]>>}} config */
        startCenter: async ({ legs, periodTicks, frames, deadTicks, limits }) => {
            const totalTicks = periodTicks * frames.length;
            if (!Number.isSafeInteger(totalTicks) || totalTicks <= 0 ||
                BigInt(totalTicks) * BigInt(limits.clockCyclesPerTick) * 1000000n >
                BigInt(limits.clockHz) * BigInt(limits.maxDurationUs)) throw new RangeError("Invalid bounded center sequence duration");
            const sequence = centerSequence(legs, periodTicks, frames, deadTicks, limits.minDwellTicks);
            return this.stimulus.startTicks({ ...sequence, limits });
        },
        limits: async () => {
            const data = await this.request(0x0614);
            if (data.length !== 12) throw new Error("Invalid stimulus limits reply");
            const clockHz = data.readUInt32LE(), clockCyclesPerTick = data.readUInt16LE(4);
            const minDwellTicks = data.readUInt16LE(6), maxEvents = data.readUInt16LE(8), maxDurationUs = data.readUInt16LE(10);
            if (!clockHz || !clockCyclesPerTick || !minDwellTicks || !maxEvents || maxEvents > (MAX_PAYLOAD - 6) / 4 ||
                !maxDurationUs) throw new Error("Invalid stimulus limits");
            return { clockHz, clockCyclesPerTick, minDwellTicks, maxEvents, maxDurationUs };
        },
        /** @param {{mask: number, limits: Awaited<ReturnType<CortexProbe["stimulus"]["limits"]>>, events: {value: number, dwellTicks: number}[]}} config */
        startTicks: async ({ mask, limits, events }) => {
            const { clockHz, clockCyclesPerTick, minDwellTicks, maxEvents, maxDurationUs } = limits;
            if (!Number.isInteger(mask) || mask < 1 || mask > 0xffff || !Array.isArray(events) ||
                !events.length || events.length > maxEvents || 6 + 4 * events.length > MAX_PAYLOAD || events.some(event =>
                    !event || !Number.isInteger(event.value) || event.value < 0 || event.value > 0xffff || (event.value & ~mask) ||
                    !Number.isInteger(event.dwellTicks) || event.dwellTicks < minDwellTicks || event.dwellTicks > 0xffff) ||
                BigInt(events.reduce((ticks, event) => ticks + event.dwellTicks, 0)) * BigInt(clockCyclesPerTick) * 1000000n >
                    BigInt(clockHz) * BigInt(maxDurationUs)) throw new RangeError("Invalid bounded tick sequence");
            const data = Buffer.alloc(6 + 4 * events.length);
            data.writeUInt16LE(mask);
            data.writeUInt32LE(clockHz, 2);
            for (const [index, event] of events.entries()) {
                data.writeUInt16LE(event.value, 6 + 4 * index);
                data.writeUInt16LE(event.dwellTicks, 8 + 4 * index);
            }
            const reply = await this.request(0x0613, data);
            if (reply.length !== 4 || !reply.readUInt32LE()) throw new Error("Invalid stimulus start reply");
            return reply.readUInt32LE();
        },
        /** @param {{mask: number, repeat?: number, events: {value: number, dwellUs: number}[]}} config */
        start: async ({ mask, repeat = 1, events }) => {
            if (!Number.isInteger(mask) || mask < 1 || mask > 0xffff || !Number.isInteger(repeat) || repeat < 1 ||
                !Array.isArray(events) || !events.length || events.length * repeat > 64 || events.some(event =>
                    !event || !Number.isInteger(event.value) || event.value < 0 || event.value > 0xffff || (event.value & ~mask) ||
                    !Number.isInteger(event.dwellUs) || event.dwellUs < 40 || event.dwellUs > 2000) ||
                events.reduce((duration, event) => duration + event.dwellUs, 0) * repeat > 8000) {
                throw new RangeError("Invalid bounded stimulus sequence");
            }
            const data = Buffer.alloc(4 + 4 * events.length);
            data.writeUInt16LE(mask);
            data.writeUInt16LE(repeat, 2);
            for (const [index, event] of events.entries()) {
                data.writeUInt16LE(event.value, 4 + 4 * index);
                data.writeUInt16LE(event.dwellUs, 6 + 4 * index);
            }
            const reply = await this.request(0x0610, data);
            if (reply.length !== 4 || !reply.readUInt32LE()) throw new Error("Invalid stimulus start reply");
            return reply.readUInt32LE();
        },
        /** @param {number} id */
        status: async id => stimulusStatus(await this.request(0x0611, stimulusId(id))),
        /** @param {number} id */
        cancel: async id => stimulusStatus(await this.request(0x0612, stimulusId(id))),
    };

    gpio = {
        /** Reenable passive input buffers after a short settling interval and sample together. */
        sampleInputs: async (/** @type {number} */ mask) => {
            if (!Number.isInteger(mask) || mask < 1 || mask > 0x3ffff) throw new RangeError("Invalid input mask");
            const data = Buffer.alloc(4);
            data.writeUInt32LE(mask);
            const reply = await this.request(0x012c, data);
            if (reply.length !== 4) throw new Error("Invalid input sample");
            return reply.readUInt32LE();
        },
        /** Pulse the sole granted reset line with an active explicit UART Tunnel. */
        resetUart: async (/** @type {number} */ pin, preamble = new Uint8Array(), settleUs = 0) => {
            if (!Number.isInteger(pin) || pin < 0 || pin > 17 || !(preamble instanceof Uint8Array) || preamble.length > 8) {
                throw new RangeError("Invalid UART reset or preamble");
            }
            if (!Number.isInteger(settleUs) || settleUs < 0 || settleUs > 10000) throw new RangeError("Invalid UART reset delay");
            const data = Buffer.from([pin, 0, 0, ...preamble]);
            data.writeUInt16LE(settleUs, 1);
            await this.request(0x012b, data);
        },
        /** Pulse the configured Nuvoton ICP RST line low under an Observe lease. */
        resetNuvoton: async () => {
            const fixture = await this.system.getFixture();
            if (fixture.protocol !== "nuvoton-icp" || fixture.resetPin == null) {
                throw new Error("A Nuvoton ICP fixture with a reset pin is required");
            }
            await this.request(0x0126, Buffer.of(fixture.resetPin));
        },
        /** Pulse ESP-01 RST or EN low under its runtime fixture policy. */
        resetEsp01: async ({ loader = false, enable = false } = {}) => {
            if (loader && enable) throw new RangeError("ROM entry requires the RST route");
            await this.request(0x0126, Buffer.from(loader ? [15, 1] : [enable ? 14 : 15]));
        },
        /** @param {number} mask */
        receive: async mask => {
            if (!Number.isInteger(mask) || mask < 1 || mask > 0x3ffff) throw new RangeError("Invalid GPIO mask");
            const payload = Buffer.alloc(mask > 0xffff ? 4 : 2);
            if (payload.length === 4) payload.writeUInt32LE(mask);
            else payload.writeUInt16LE(mask);
            await this.request(0x0102, payload);
        },
        snapshot: async () => {
            const reply = await this.request(0x0103);
            if (![2, 4].includes(reply.length)) throw new Error("Invalid GPIO snapshot reply");
            return reply.length === 4 ? reply.readUInt32LE(0) : reply.readUInt16LE(0);
        },
        release: async () => { await this.request(0x0104); },
        /** @param {{mask: number, dwellUs: number, values: number[]}} config */
        driveBatch: async ({ mask, dwellUs, values }) => {
            if (!Number.isInteger(mask) || mask < 1 || mask > 0xffff || !Number.isInteger(dwellUs) ||
                dwellUs < 40 || dwellUs > 2000 || !Array.isArray(values) || values.length < 2 || values.length > 64 ||
                values.length * dwellUs > 8000 || values.some(value => !Number.isInteger(value) || value < 0 || value > 0xffff || (value & ~mask))) {
                throw new RangeError("Invalid bounded GPIO pattern batch");
            }
            const payload = Buffer.alloc(4 + 2 * values.length);
            payload.writeUInt16LE(mask);
            payload.writeUInt16LE(dwellUs, 2);
            for (const [index, value] of values.entries()) payload.writeUInt16LE(value, 4 + 2 * index);
            await this.request(0x0105, payload);
        },
        /** @param {number} pin */
        status: async pin => {
            if (!Number.isInteger(pin) || pin < 0 || pin > 28) throw new RangeError("Expected GP0-GP28");
            const data = await this.request(0x0101, Uint8Array.of(pin));
            if (data.length !== 7) throw new Error("Invalid GPIO status reply");
            return { pin, function: data[0], level: Boolean(data[1] & 1), outputEnabled: Boolean(data[1] & 2),
                pullUp: Boolean(data[1] & 4), pullDown: Boolean(data[1] & 8), inputEnabled: Boolean(data[1] & 16),
                padIsolated: Boolean(data[1] & 32), padOutputDisabled: Boolean(data[1] & 64),
                driver: data[2], observers: data.readUInt32LE(3) };
        },
        /** @param {{pin: string, mode: string}} config */
        configure: async ({ pin, mode }) => {
            if (mode !== "input" || !/^D(?:[0-9]|1[0-7])$/.test(pin)) throw new Error("Only passive D0-D17 input is supported");
            await this.request(0x0100, Buffer.from([Number(pin.slice(1))]));
        }
    };

    tunnel = {
        /** @param {{protocol: string, enabled?: boolean}} config */
        configure: async ({ protocol, enabled = true }) => {
            if (protocol !== "software-loopback" || typeof enabled !== "boolean") throw new Error("Only software loopback is supported");
            await this.request(0x0700, Buffer.from([Number(enabled)]));
        }
    };

    capture = {
        /** @param {{hz: number, count: number, mask?: number, mode?: number, pin?: number, width?: number}} config */
        start: async ({ hz, count, width, mask, mode = 0, pin = 0 }) => {
            const wide = width === 32 || (mask ?? 0) > 0xffff || pin >= 16;
            const sampleWidth = wide && width === undefined ? 32 : width;
            mask ??= wide ? 0x3ffff : 2 ** (sampleWidth ?? 16) - 1;
            if (![hz, count, mask, mode, pin].every(Number.isInteger) || hz < 10000 || hz > 20000000 ||
                count < 1 || count > (sampleWidth === undefined ? 4096 : 65535) ||
                mask < 1 || mask > (wide ? 0x3ffff : 0xffff) || mode < 0 || mode > 5 ||
                (wide && sampleWidth !== 32) ||
                (sampleWidth !== undefined && (![1, 2, 4, 8, 16, 32].includes(sampleWidth) ||
                    mask >= 2 ** sampleWidth || mode === 4)) ||
                (mode === 4 && count < 5) || ((mode === 1 || mode === 2) ? pin < 0 || pin > (wide ? 17 : 15) : pin !== 0)) {
                throw new RangeError("Invalid passive capture configuration");
            }
            const data = Buffer.alloc(wide ? 13 : sampleWidth === undefined ? 10 : 11);
            const modeOffset = wide ? 10 : 8;
            data.writeUInt32LE(hz);
            data.writeUInt16LE(count, 4);
            if (wide) data.writeUInt32LE(mask, 6);
            else data.writeUInt16LE(mask, 6);
            data[modeOffset] = mode;
            data[modeOffset + 1] = pin;
            if (sampleWidth !== undefined) data[modeOffset + 2] = sampleWidth;
            await this.request(0x0600, data);
        },
        limits: async () => {
            const data = await this.request(0x0605);
            if (data.length !== 3 || ![0, 1, 2, 4, 8, 16, 32].includes(data[2])) throw new Error("Invalid capture limits");
            return { capacityWords: data.readUInt16LE(), width: data[2] };
        },
        /** @param {number} offset @param {number} count */
        readPacked: async (offset, count) => {
            if (!Number.isInteger(offset) || offset < 0 || offset > 32767 ||
                !Number.isInteger(count) || count < 1 || count > 64) throw new RangeError("Invalid packed capture range");
            const data = Buffer.alloc(4);
            data.writeUInt16LE(offset);
            data.writeUInt16LE(count, 2);
            const reply = await this.request(0x0604, data);
            if (reply.length !== 4 * count) throw new Error("Invalid packed capture reply");
            return reply;
        },
        /** @param {number} offset @param {number} maxRuns */
        readRle: async (offset, maxRuns = 64, { wide = false } = {}) => {
            if (!Number.isInteger(offset) || offset < 0 || offset > 65534 ||
                !Number.isInteger(maxRuns) || maxRuns < 1 || maxRuns > 64) throw new RangeError("Invalid RLE capture range");
            const stride = wide ? 6 : 4;
            const data = Buffer.alloc(wide ? 5 : 4);
            data.writeUInt16LE(offset);
            data.writeUInt16LE(maxRuns, 2);
            if (wide) data[4] = 32;
            const reply = await this.request(0x0606, data);
            if (reply.length < 2 + stride || (reply.length - 2) % stride || reply.length > 2 + stride * maxRuns) {
                throw new Error("Invalid RLE capture reply");
            }
            const nextOffset = reply.readUInt16LE();
            const runs = [];
            let samples = 0;
            for (let cursor = 2; cursor < reply.length; cursor += stride) {
                const length = reply.readUInt16LE(cursor);
                if (!length) throw new Error("Empty RLE run");
                samples += length;
                runs.push({ length, value: wide ? reply.readUInt32LE(cursor + 2) : reply.readUInt16LE(cursor + 2) });
            }
            if (samples > 1024 || nextOffset !== offset + samples) throw new Error("Invalid RLE continuation offset");
            return { nextOffset, runs };
        },
        status: async () => {
            const data = await this.request(0x0601);
            if (data.length !== 19 || data[0] > 4) throw new Error("Invalid capture status");
            const clockHz = data.readUInt32LE(3), divisor256 = data.readUInt32LE(7);
            return { state: ["idle", "running", "done", "overflow", "timeout"][data[0]],
                count: data.readUInt16LE(1), clockHz, divisor256, sampleHz: divisor256 ? 128 * clockHz / divisor256 : 0,
                armedUs: data.readBigUInt64LE(11) };
        },
        /** @param {number} offset @param {number} count */
        read: async (offset, count) => {
            if (!Number.isInteger(offset) || offset < 0 || offset > 65534 ||
                !Number.isInteger(count) || count < 1 || count > 128) throw new RangeError("Invalid capture range");
            const data = Buffer.alloc(4);
            data.writeUInt16LE(offset);
            data.writeUInt16LE(count, 2);
            const result = await this.request(0x0602, data);
            if (result.length === count * 4) return Array.from({ length: count }, (_, index) => result.readUInt32LE(index * 4));
            if (result.length !== count * 2) throw new Error("Invalid capture data length");
            return Array.from({ length: count }, (_, index) => result.readUInt16LE(index * 2));
        },
        cancel: async () => { await this.request(0x0603); }
    };

    #loadingMacro = false;

    /** @param {Uint8Array} modulePackage */
    async #installMacro(modulePackage) {
        if (this.#loadingMacro) throw new Error("A macro upload is already in progress");
        if (!(modulePackage instanceof Uint8Array) || modulePackage.length < 66 || modulePackage.length > 82656) {
            throw new RangeError("Invalid macro package size");
        }
        const image = Buffer.from(modulePackage);
        if (["MAC3", "MOD4"].includes(image.toString("ascii", 0, 4))) {
            const schema = parseMacroV3(image);
            if (image.length !== image.readUInt32LE(60) + schema.codeBytes + schema.initialBytes)
                throw new Error("Incomplete ABI 3 package");
        }
        else if (image.length > 4176) throw new RangeError("Invalid legacy macro package size");
        this.#loadingMacro = true;
        try {
            for (let offset = 0; offset < image.length; offset += 1020) {
                const chunk = image.subarray(offset, offset + 1020);
                const data = Buffer.alloc(4 + chunk.length);
                data.writeUInt32LE(offset);
                chunk.copy(data, 4);
                await this.request(0x0641, data);
            }
            const size = Buffer.alloc(4);
            size.writeUInt32LE(image.length);
            await this.request(0x0642, size);
        } finally {
            this.#loadingMacro = false;
        }
    }

    async #inspectMacro(/** @type {number} */ command) {
        const data = await this.request(command);
        if (command === 0x0640 && data.length === 72 && ["MAC3", "MOD4"].includes(data.toString("ascii", 8, 12))) {
            const manifest = await this.request(0x0661);
            if (manifest.length < 64 || data.subarray(8).some((byte, index) => byte !== manifest[index]))
                throw new Error("Macro changed during inspection");
            const schema = parseMacroV3(manifest);
            return { loadAddress: schema.loadAddress, abi: schema.abi ?? 3, imageLimit: 65536,
                module: { ...schema, access: schema.capability === 4 || schema.endpointDirections?.includes("output") ? "cooperative" : "observe",
                    capability: schema.capability === 8 ? "hil" : schema.capability === 4 ? "timed-digital" : schema.capability === 2 ? "timestamped-edges" : "passive-digital",
                    imageBytes: schema.codeBytes, crc32: data.readUInt32LE(56) } };
        }
        if (data.length !== 72 && data.length !== 88 || data.readUInt16LE(4) !== 1 ||
            data[8] && data.toString("ascii", 8, 12) !== "MAC1" ||
            (data.length === 88) !== (data.readUInt16LE(12) === 2)) {
            throw new Error("Invalid macro slot reply");
        }
        const name = (/** @type {number} */ offset) => data.toString("ascii", offset, offset + 16).split("\0", 1)[0];
        return {
            loadAddress: data.readUInt32LE(0), abi: data.readUInt16LE(4), imageLimit: data.readUInt16LE(6),
            module: data[8] ? {
                name: name(24), version: data.readUInt32LE(20), endpoint: name(40), access: "observe",
                capability: data.length === 88 ? "timed-digital" : "passive-digital", imageBytes: data.readUInt32LE(56), maxSamples: data.readUInt32LE(64),
                ...(data.length === 88 ? { outputEndpoint: name(72), outputAccess: "drive", maxEvents: data.readUInt32LE(64) } : {}),
                crc32: data.readUInt32LE(68)
            } : null
        };
    }

    /** @param {MotionConfig} config @param {number} [previous] */
    async #linkMotion(config, previous) {
        const { step, direction, a, b } = config.bindings;
        const pins = [step, direction, a, b];
        const { initialAB, setupTicks, holdTicks, responseTicks, spacingTicks } = config;
        const ticks = [setupTicks, holdTicks, responseTicks, spacingTicks];
        if (new Set(pins).size !== 4 || pins.some(pin => !Number.isInteger(pin) || pin < 0 || pin > 15) ||
            !Number.isInteger(initialAB) || initialAB < 0 || initialAB > 3 ||
            ticks.some(tick => !Number.isInteger(tick) || tick < 0 || tick > 0xffffffff) || !responseTicks || !spacingTicks) {
            throw new RangeError("Invalid STEP/DIR quadrature bindings or timing");
        }
        const data = previous === undefined ? Buffer.alloc(25) : motionHandle(previous, 25);
        data.set([...pins, initialAB], 4);
        ticks.forEach((tick, index) => data.writeUInt32LE(tick, 9 + 4 * index));
        const result = await this.request(0x0650, data);
        if (result.length !== 8 || !result.readUInt32LE(0) || !result.readUInt32LE(4)) throw new Error("Invalid motion link reply");
        return { handle: result.readUInt32LE(0), tickUs: result.readUInt32LE(4) };
    }

    motion = {
        create: (/** @type {MotionConfig} */ config) => this.#linkMotion(config),
        rebind: (/** @type {number} */ handle, /** @type {MotionConfig} */ config) => this.#linkMotion(config, handle),
        arm: async (/** @type {number} */ handle, /** @type {number} */ durationUs) => {
            if (!Number.isInteger(durationUs) || durationUs < 1 || durationUs > 2000000) throw new RangeError("Invalid motion duration");
            const data = motionHandle(handle, 8);
            data.writeUInt32LE(durationUs, 4);
            await this.request(0x0651, data);
        },
        read: async (/** @type {number} */ handle, { diagnostics = false } = {}) => {
            const data = motionHandle(handle, diagnostics ? 5 : 4);
            if (diagnostics) data[4] = 1;
            const result = await this.request(0x0652, data);
            if (result.length !== (diagnostics ? 37 : 29) || result[0] >= motionStates.length) throw new Error("Invalid motion status reply");
            return { state: motionStates[result[0]], steps: result.readUInt32LE(1), position: result.readInt32LE(5),
                setupViolations: result.readUInt32LE(9), holdViolations: result.readUInt32LE(13),
                overruns: result.readUInt32LE(17), lastHighTicks: result.readUInt32LE(21),
                lastPeriodTicks: result.readUInt32LE(25),
                ...(diagnostics ? { captureOverruns: result.readUInt32LE(29), queueOverruns: result.readUInt32LE(33) } : {}) };
        },
        stop: async (/** @type {number} */ handle) => { await this.request(0x0653, motionHandle(handle)); },
        unlink: async (/** @type {number} */ handle) => { await this.request(0x0654, motionHandle(handle)); },
        grantMacro: async (/** @type {number} */ handle) => { await this.request(0x0655, motionHandle(handle)); }
    };

    /** @param {PwmConfig} config @param {number} [previous] */
    async #linkPwm({ bindings, pwmActiveHigh = true, directionActiveHigh = true, output }, previous) {
        const pins = [bindings.pwm, bindings.direction];
        if (pins[0] === pins[1] || pins.some(pin => !Number.isInteger(pin) || pin < 0 || pin > 15) ||
            typeof pwmActiveHigh !== "boolean" || typeof directionActiveHigh !== "boolean") throw new RangeError("Invalid DIR/PWM bindings");
        const size = output ? 17 : 8;
        const data = previous === undefined ? Buffer.alloc(size) : motionHandle(previous, size);
        data.set([...pins, Number(pwmActiveHigh) + 2 * Number(directionActiveHigh), Number(Boolean(output))], 4);
        if (output) encodePwm(data, 8, output);
        const result = await this.request(0x0656, data);
        if (result.length !== 8 || !result.readUInt32LE(0) || !result.readUInt32LE(4)) throw new Error("Invalid DIR/PWM link reply");
        return { handle: result.readUInt32LE(0), tickUs: result.readUInt32LE(4) };
    }

    dirPwm = {
        create: (/** @type {PwmConfig} */ config) => this.#linkPwm(config),
        rebind: (/** @type {number} */ handle, /** @type {PwmConfig} */ config) => this.#linkPwm(config, handle),
        arm: this.motion.arm,
        stop: this.motion.stop,
        unlink: this.motion.unlink,
        update: async (/** @type {number} */ handle, /** @type {PwmParameters} */ parameters) => {
            const data = motionHandle(handle, 13);
            encodePwm(data, 4, parameters);
            await this.request(0x0657, data);
        },
        read: async (/** @type {number} */ handle) => {
            const result = await this.request(0x0658, motionHandle(handle));
            if (result.length !== 35 || result[0] >= motionStates.length) throw new Error("Invalid DIR/PWM status reply");
            const flags = result[1], periodTicks = flags & 2 ? result.readUInt32LE(19) : null;
            const activeTicks = flags & 4 ? result.readUInt32LE(23) : null;
            return { state: motionStates[result[0]], observedLevels: flags & 1 ? { pwm: Boolean(result[2] & 1),
                direction: Boolean(result[2] & 2) } : null, captureOverruns: result.readUInt32LE(3),
                observedTicks: result.readUInt32LE(7), pwmEdges: result.readUInt32LE(11), directionEdges: result.readUInt32LE(15),
                periodTicks, activeTicks, duty: (flags & 8) && periodTicks && activeTicks !== null ? activeTicks / periodTicks : null,
                directionAfterPwmTicks: flags & 16 ? result.readUInt32LE(27) : null,
                pwmAfterDirectionTicks: flags & 32 ? result.readUInt32LE(31) : null, coincident: Boolean(flags & 64) };
        }
    };

    /** @param {BridgeConfig} config @param {number} [previous] */
    async #linkBridge({ legs, output }, previous) {
        if (!Array.isArray(legs) || legs.length < 1 || legs.length > 5) throw new RangeError("Expected one to five half-bridge legs");
        const pins = legs.flatMap(leg => [leg.high, leg.low]);
        if (new Set(pins).size !== pins.length || pins.some(pin => !Number.isInteger(pin) || pin < 0 || pin > 15)) {
            throw new RangeError("Half-bridge legs require distinct HIL pins");
        }
        const period = output?.periodTicks ?? 0;
        if (output && (!Number.isInteger(period) || period < 2 || period > 62500 || output.legs?.length !== legs.length)) {
            throw new RangeError("Invalid half-bridge period or output leg count");
        }
        const stride = output ? 11 : 3;
        const size = 10 + legs.length * stride;
        const data = previous === undefined ? Buffer.alloc(size) : motionHandle(previous, size);
        data.set([legs.length, Number(Boolean(output))], 4);
        data.writeUInt32LE(period, 6);
        legs.forEach(({ high, low, highActiveHigh = true, lowActiveHigh = true }, index) => {
            if (typeof highActiveHigh !== "boolean" || typeof lowActiveHigh !== "boolean") throw new TypeError("Invalid half-bridge polarity");
            const offset = 10 + stride * index;
            data.set([high, low, Number(highActiveHigh) + 2 * Number(lowActiveHigh)], offset);
            if (!output) return;
            const { phaseTicks, highTicks, lowToHighTicks, highToLowTicks } = output.legs[index];
            const ticks = [phaseTicks, highTicks, lowToHighTicks, highToLowTicks];
            const constant = highTicks === 0 || highTicks === period;
            if (ticks.some(value => !Number.isInteger(value) || value < 0 || value > period) || phaseTicks >= period ||
                (constant ? phaseTicks || lowToHighTicks || highToLowTicks : highTicks < 2 || lowToHighTicks < 2 ||
                    highToLowTicks < 2 || highTicks + lowToHighTicks + highToLowTicks + 2 > period)) {
                throw new RangeError("Invalid half-bridge timing");
            }
            ticks.forEach((value, field) => data.writeUInt16LE(value, offset + 3 + 2 * field));
        });
        const result = await this.request(0x0659, data);
        if (result.length !== 8 || !result.readUInt32LE(0) || !result.readUInt32LE(4)) throw new Error("Invalid half-bridge link reply");
        return { handle: result.readUInt32LE(0), tickUs: result.readUInt32LE(4) };
    }

    halfBridge = {
        create: (/** @type {BridgeConfig} */ config) => this.#linkBridge(config),
        rebind: (/** @type {number} */ handle, /** @type {BridgeConfig} */ config) => this.#linkBridge(config, handle),
        arm: this.motion.arm,
        stop: this.motion.stop,
        unlink: this.motion.unlink,
        read: async (/** @type {number} */ handle) => {
            const result = await this.request(0x065a, motionHandle(handle));
            const count = result[1];
            if (count < 1 || count > 5 || result.length !== 17 + count * 22 || result[0] >= motionStates.length) {
                throw new Error("Invalid half-bridge status reply");
            }
            const lastChangeMask = result.readUInt16LE(15);
            return { state: motionStates[result[0]], captureOverruns: result.readUInt32LE(3), observedTicks: result.readUInt32LE(7),
                lastChangeTick: lastChangeMask ? result.readUInt32LE(11) : null, lastChangeMask,
                legs: Array.from({ length: count }, (_, index) => {
                    const offset = 17 + index * 22, levels = result[offset], flags = result[offset + 1];
                    return { observedLevels: result[2] ? { high: Boolean(levels & 1), low: Boolean(levels & 2) } : null,
                        overlaps: result.readUInt32LE(offset + 2), lowToHighTicks: flags & 1 ? result.readUInt32LE(offset + 6) : null,
                        highToLowTicks: flags & 2 ? result.readUInt32LE(offset + 10) : null,
                        unresolvedLowToHigh: result.readUInt32LE(offset + 14), unresolvedHighToLow: result.readUInt32LE(offset + 18) };
                }) };
        }
    };

    macros = {
        capabilitiesV3: async () => {
            const data = await this.request(0x0660);
            if (data.length !== 32 || data.readUInt32LE(0) !== 3) throw new Error("Invalid ABI 3 capabilities");
            return { abi: 3, codeBytes: data.readUInt32LE(4), dataBytes: data.readUInt32LE(8),
                endpoints: data.readUInt32LE(12), fields: data.readUInt32LE(16), services: data.readUInt32LE(20),
                loadAddress: data.readUInt32LE(24), dataAddress: data.readUInt32LE(28) };
        },
        describeV3: async () => parseMacroV3(await this.request(0x0661)),
        edgeInfoV3: async () => {
            const data = await this.request(0x0664);
            if (data.length !== 16) throw new Error("Invalid ABI 3 edge capabilities");
            const uncertainty = data.readUInt32LE(4);
            return { resolutionUs: data.readUInt32LE(0), measuredUncertaintyUs: uncertainty === 0xffffffff ? null : uncertainty,
                endpoints: data.readUInt32LE(8), clockHz: data.readUInt32LE(12) };
        },
        startV3: async (/** @type {{bindings: Record<string, number>, parameters: Record<string, number>, hz?: number, durationMs?: number, periodUs?: number, durationUs?: number, openDrain?: boolean, samples?: number}} */ options) => {
            const schema = await this.macros.describeV3();
            const { bindings, parameters, hz, durationMs, periodUs, durationUs, openDrain = false, samples } = options;
            const hil = schema.capability === 8;
            const rate = hil ? periodUs : schema.capability === 4 ? durationMs : hz;
            if (!bindings || !parameters || Object.keys(bindings).length !== schema.endpoints.length ||
                Object.keys(parameters).length !== schema.parameters.length || typeof rate !== "number" || !Number.isInteger(rate) ||
                (hil ? rate < 1 || rate > 0xffffffff : schema.capability === 4 ? rate < 10 || rate > 10000 : rate < 10000 || rate > 20000000) ||
                (schema.capability === 2 && rate !== 1000000) || typeof openDrain !== "boolean" ||
                (schema.capability !== 4 && openDrain) ||
                (hil ? typeof durationUs !== "number" || !Number.isInteger(durationUs) || durationUs < 1 || durationUs > 30000000 || samples !== undefined :
                    typeof samples !== "number" || !Number.isInteger(samples) || samples < 1 || samples > schema.maxSamples)) throw new RangeError("Invalid ABI 3 start");
            const pins = schema.endpoints.map(name => {
                if (!Object.hasOwn(bindings, name) || !Number.isInteger(bindings[name]) || bindings[name] < 0 || bindings[name] > (schema.capability === 4 ? 15 : 17))
                    throw new RangeError("Invalid ABI 3 endpoint binding");
                return bindings[name];
            });
            if (new Set(pins).size !== pins.length) throw new RangeError("ABI 3 endpoints must be distinct");
            if (schema.capability === 4 && openDrain) pins[1] |= 0x80;
            const data = Buffer.alloc(12 + pins.length + 4 * schema.parameters.length + (hil ? 4 : 0));
            data.writeUInt32LE(rate, 0);
            data.writeUInt16LE(hil ? 0 : /** @type {number} */ (samples), 4);
            data[6] = pins.length; data[7] = schema.parameters.length;
            data.writeUInt32LE(schema.manifestCrc, 8);
            data.set(pins, 12);
            schema.parameters.forEach((field, index) => {
                const value = parameters[field.name];
                if (!Object.hasOwn(parameters, field.name) || !Number.isInteger(value) || value < field.min || value > field.max)
                    throw new RangeError("Invalid ABI 3 parameter");
                data.writeUInt32LE(value >>> 0, 12 + pins.length + 4 * index);
            });
            if (hil) data.writeUInt32LE(/** @type {number} */ (durationUs), 12 + pins.length + 4 * schema.parameters.length);
            const reply = await this.request(0x0662, data);
            if (reply.length !== 4 || !reply.readUInt32LE(0)) throw new Error("Invalid ABI 3 run reply");
            return reply.readUInt32LE(0);
        },
        resultsV3: async (/** @type {number} */ id) => {
            const schema = await this.macros.describeV3();
            const data = await this.request(0x0663, macroRunId(id));
            if (!data.length || data[0] !== schema.results.length || data.length !== 1 + data[0] * 4)
                throw new Error("Invalid ABI 3 results");
            return Object.fromEntries(schema.results.map((field, index) => [field.name,
                field.type === "i32" ? data.readInt32LE(1 + 4 * index) : data.readUInt32LE(1 + 4 * index)]));
        },
        inspect: () => this.#inspectMacro(0x0640),
        list: async () => {
            const { module } = await this.macros.inspect();
            return module ? [module] : [];
        },
        load: (/** @type {Uint8Array} */ data) => this.#installMacro(data),
        replace: (/** @type {Uint8Array} */ data) => this.#installMacro(data),
        save: async () => { await this.request(0x0648); },
        listSaved: async () => {
            const { module } = await this.#inspectMacro(0x0649);
            return module ? [module] : [];
        },
        restoreInactive: async () => { await this.request(0x064a); },
        removeSaved: async () => { await this.request(0x064b); },
        start: async (/** @type {{bindings: Record<string, number>, hz: number, samples: number, parameter?: number}} */ options) => {
            const { bindings, hz, samples, parameter = 0 } = options;
            const entries = Object.entries(bindings);
            if (entries.length !== 1) throw new RangeError("One macro endpoint binding is required");
            const [[name, pin]] = entries;
            if (!/^[a-zA-Z0-9_-]{1,15}$/.test(name) || !Number.isInteger(pin) || pin < 0 || pin > 15 ||
                !Number.isInteger(hz) || hz < 10000 || hz > 20000000 || !Number.isInteger(samples) || samples < 1 || samples > 4096) {
                throw new RangeError("Invalid macro capture binding or budget");
            }
            const data = Buffer.alloc(27);
            data.writeUInt32LE(hz);
            data.writeUInt16LE(samples, 4);
            data.writeUInt32LE(macroWord(parameter), 6);
            data[10] = pin;
            data.write(name, 11, "ascii");
            const reply = await this.request(0x0643, data);
            if (reply.length !== 4 || !reply.readUInt32LE(0)) throw new Error("Invalid macro run reply");
            return reply.readUInt32LE(0);
        },
        startTimed: async (/** @type {{input: {name: string, pin: number}, output: {name: string, pin: number, openDrain?: boolean}, durationMs: number, parameter?: number}} */ options) => {
            const { input, output, durationMs, parameter = 0 } = options;
            if (![input, output].every(binding => /^[a-zA-Z0-9_-]{1,15}$/.test(binding.name) &&
                Number.isInteger(binding.pin) && binding.pin >= 0 && binding.pin <= 15) ||
                input.pin === output.pin || input.name === output.name || !Number.isInteger(durationMs) || durationMs < 10 || durationMs > 10000 ||
                (output.openDrain !== undefined && typeof output.openDrain !== "boolean")) {
                throw new RangeError("Invalid timed macro bindings or duration");
            }
            const data = Buffer.alloc(42);
            data.writeUInt32LE(durationMs);
            data.writeUInt32LE(macroWord(parameter), 4);
            data[8] = input.pin;
            data[9] = output.pin | (output.openDrain ? 0x80 : 0);
            data.write(input.name, 10, "ascii");
            data.write(output.name, 26, "ascii");
            const reply = await this.request(0x0643, data);
            if (reply.length !== 4 || !reply.readUInt32LE(0)) throw new Error("Invalid macro run reply");
            return reply.readUInt32LE(0);
        },
        poll: async (/** @type {number} */ id) => {
            const reply = await this.request(0x0644, macroRunId(id));
            const state = [null, "running", "done", "stopped", "failed", "overflow", "timeout", "missed"][reply[0]];
            if (![9, 21, 39, 43].includes(reply.length) || !state ||
                (reply.length >= 39 && (reply[25] >= hilErrors.length || reply[26] > 1))) throw new Error("Invalid macro status reply");
            return { state, result: reply.readUInt32LE(1), samplesProcessed: reply.readUInt32LE(5),
                ...(reply.length === 21 ? { missedDeadlines: reply.readUInt32LE(9), rejectedPulses: reply.readUInt32LE(13),
                    completedPulses: reply.readUInt32LE(17) } : {}),
                ...(reply.length === 39 || reply.length === 43 ? { periodUs: reply.readUInt32LE(9), overruns: reply.readUInt32LE(13),
                    maxLatencyUs: reply.readBigUInt64LE(17), error: hilErrors[reply[25]], releaseFailed: Boolean(reply[26]),
                    deadlineUs: reply.readBigUInt64LE(27), inputMask: reply.length === 43 ? reply.readUInt32LE(35) : reply.readUInt16LE(35),
                    outputMask: reply.length === 43 ? reply.readUInt32LE(39) : reply.readUInt16LE(37) } : {}) };
        },
        send: async (/** @type {number} */ id, /** @type {number} */ value) => {
            const data = macroRunId(id, 8);
            data.writeUInt32LE(macroWord(value), 4);
            await this.request(0x0645, data);
        },
        stop: async (/** @type {number} */ id) => { await this.request(0x0646, macroRunId(id)); },
        unload: async () => { await this.request(0x0647); }
    };
    modules = modules(this);

    /** @param {number} kind @param {string} name @param {Uint8Array} payload */
    async #benchPut(kind, name, payload) {
        const commit = benchRecord(kind, name, 28);
        if (!(payload instanceof Uint8Array) || !payload.length || payload.length > (kind === 1 ? 82656 : 32768))
            throw new RangeError("Invalid bench record size");
        if (this.#loadingMacro) throw new Error("An upload is already in progress");
        this.#loadingMacro = true;
        try {
            for (let offset = 0; offset < payload.length; offset += 1020) {
                const chunk = payload.subarray(offset, offset + 1020), data = Buffer.alloc(4 + chunk.length);
                data.writeUInt32LE(offset, 0);
                data.set(chunk, 4);
                await this.request(0x0672, data);
            }
            commit.writeUInt32LE(payload.length, 20);
            commit.writeUInt32LE(crc32(payload), 24);
            await this.request(0x0673, commit, { timeoutMs: 120000 });
        } finally { this.#loadingMacro = false; }
    }

    /** @param {number} kind @param {string} name */
    async #benchRead(kind, name) {
        const record = (await this.bench.list()).find(item => item.kind === kind && item.name === name);
        if (!record) throw new Error("Bench record not found");
        const result = Buffer.alloc(record.size);
        for (let offset = 0; offset < result.length; offset += MAX_PAYLOAD) {
            const length = Math.min(MAX_PAYLOAD, result.length - offset), request = benchRecord(kind, name, 26);
            request.writeUInt32LE(offset, 20);
            request.writeUInt16LE(length, 24);
            const data = await this.request(0x0674, request);
            if (data.length !== length) throw new Error("Invalid bench read length");
            data.copy(result, offset);
        }
        if (crc32(result) !== record.crc32) throw new Error("Bench record changed or is corrupt");
        return result;
    }

    bench = {
        capabilities: async () => {
            const data = await this.request(0x0670);
            if (data.length !== 17 || data[16] > 1) throw new Error("Invalid bench capabilities");
            return { records: data.readUInt32LE(0), moduleBytes: data.readUInt32LE(4), configBytes: data.readUInt32LE(8),
                bankBytes: data.readUInt32LE(12), writable: Boolean(data[16]) };
        },
        list: async () => {
            const request = Buffer.alloc(4);
            request.writeUInt32LE(0xffffffff, 0);
            const header = await this.request(0x0671, request);
            if (header.length !== 8 || header.readUInt32LE(4) > 64) throw new Error("Invalid bench list");
            const generation = header.readUInt32LE(0), count = header.readUInt32LE(4), records = [];
            for (let index = 0; index < count; ++index) {
                request.writeUInt32LE(index, 0);
                const data = await this.request(0x0671, request);
                if (data.length !== 36 || data.readUInt32LE(0) !== generation || data.readUInt32LE(4) !== count)
                    throw new Error("Bench library changed during listing");
                const kind = data.readUInt32LE(8), name = data.toString("ascii", 12, 28).split("\0", 1)[0];
                const size = data.readUInt32LE(28);
                if ((kind !== 1 && kind !== 2) || !/^[a-zA-Z0-9_-]{1,15}$/.test(name) || !size ||
                    size > (kind === 1 ? 82656 : 32768)) throw new Error("Invalid bench record");
                records.push({ kind, name, size, crc32: data.readUInt32LE(32) });
            }
            return records;
        },
        saveModule: async () => { await this.request(0x0677, Buffer.alloc(0), { timeoutMs: 120000 }); },
        restoreModule: async (/** @type {string} */ name) => { await this.request(0x0675, benchRecord(1, name)); },
        removeModule: async (/** @type {string} */ name) => { await this.request(0x0676, benchRecord(1, name), { timeoutMs: 120000 }); },
        readModule: (/** @type {string} */ name) => this.#benchRead(1, name),
        putModule: async (/** @type {string} */ name, /** @type {Uint8Array} */ payload) => {
            if (!(payload instanceof Uint8Array) || payload.length < 66) throw new RangeError("Invalid macro package");
            const data = Buffer.from(payload);
            if (["MAC3", "MOD4"].includes(data.toString("ascii", 0, 4))) {
                const schema = parseMacroV3(data);
                if (schema.name !== name || data.length !== data.readUInt32LE(60) + schema.codeBytes + schema.initialBytes)
                    throw new Error("Macro identity or package length mismatch");
            } else if (data.toString("ascii", 0, 4) !== "MAC1" || data.length > 4176 ||
                data.toString("ascii", 16, 32).split("\0", 1)[0] !== name) throw new Error("Macro identity mismatch");
            await this.#benchPut(1, name, data);
        },
        putConfig: async (/** @type {string} */ name, /** @type {object} */ value) => {
            if (!value || typeof value !== "object" || Array.isArray(value) ||
                !["target", "fixture", "calibration"].includes(/** @type {{kind?: string}} */ (value).kind ?? ""))
                throw new TypeError("Bench configuration must specify target, fixture, or calibration kind");
            const payload = Buffer.from(JSON.stringify({ format: "cortex-probe-bench", version: 1, value }), "utf8");
            await this.#benchPut(2, name, payload);
        },
        getConfig: async (/** @type {string} */ name) => {
            const record = JSON.parse((await this.#benchRead(2, name)).toString("utf8"));
            if (!record || record.format !== "cortex-probe-bench" || record.version !== 1 ||
                !record.value || typeof record.value !== "object" || Array.isArray(record.value) ||
                !["target", "fixture", "calibration"].includes(record.value.kind))
                throw new Error("Unsupported bench configuration");
            return record.value;
        },
        removeConfig: async (/** @type {string} */ name) => { await this.request(0x0676, benchRecord(2, name), { timeoutMs: 120000 }); }
    };

    ioSession = {
        /** @param {{version: number, hz: number, count: number, signals: {name: string, pin: number}[], trigger?: {signal: string, edge: 'rising'|'falling'}, signal?: AbortSignal}} config */
        capture: async ({ version, hz, count, signals, trigger, signal, ...unsupported }) => {
            if (version !== 1 || Object.keys(unsupported).length || !Array.isArray(signals) || !signals.length || signals.length > 16) {
                throw new RangeError("Invalid passive I/O session configuration");
            }
            const pins = new Map();
            let mask = 0;
            for (const entry of signals) {
                if (!entry || typeof entry.name !== "string" || !entry.name.length || pins.has(entry.name) ||
                    !Number.isInteger(entry.pin) || entry.pin < 0 || entry.pin > 15 || (mask & (1 << entry.pin))) {
                    throw new RangeError("I/O session signals must have unique names and pins 0–15");
                }
                pins.set(entry.name, entry.pin);
                mask |= 1 << entry.pin;
            }
            if (trigger !== undefined && (!trigger || !pins.has(trigger.signal) ||
                !["rising", "falling"].includes(trigger.edge))) throw new RangeError("Invalid I/O session trigger");
            const width = [1, 2, 4, 8, 16].find(candidate => mask < 2 ** candidate);
            if (this.#ioCaptureActive) throw new Error("An I/O capture session is already active");
            this.#ioCaptureActive = true;
            let started = false;
            try {
                signal?.throwIfAborted();
                await this.capture.start({ hz, count, mask, width, mode: trigger ? (trigger.edge === "rising" ? 1 : 2) : 0,
                    pin: trigger ? pins.get(trigger.signal) : 0 });
                started = true;
                let status;
                do {
                    signal?.throwIfAborted();
                    status = await this.capture.status();
                    if (status.state === "running") await new Promise(resolve => setTimeout(resolve, 5));
                } while (status.state === "running");
                signal?.throwIfAborted();
                if (status.state === "overflow" || status.state === "timeout") return { ...status, samples: [], edges: [] };
                if (status.state !== "done" || status.count !== count || !(status.sampleHz > 0)) {
                    throw new Error("I/O capture did not return the requested sample window");
                }
                const samples = [];
                for (let offset = 0; offset < count; offset += 128) {
                    signal?.throwIfAborted();
                    samples.push(...await this.capture.read(offset, Math.min(128, count - offset)));
                }
                const samplePeriodUs = 1e6 / status.sampleHz;
                const edges = [];
                for (let index = 1; index < samples.length; ++index) {
                    const changed = samples[index] ^ samples[index - 1];
                    if (!changed) continue;
                    edges.push({ index, timeUs: index * samplePeriodUs, levels: samples[index], changed,
                        signals: [...pins].filter(([, pin]) => changed & (1 << pin)).map(([name, pin]) =>
                            ({ name, high: !!(samples[index] & (1 << pin)) })) });
                }
                return { ...status, samplePeriodUs, samples, edges };
            } finally {
                try {
                    if (started) await this.capture.cancel();
                } finally {
                    this.#ioCaptureActive = false;
                }
            }
        }
    };

    captureStream = {
        /** @param {{hz: number, width: number, mask?: number}} config */
        start: async ({ hz, width, mask = width === 32 ? 0x3ffff : 2 ** width - 1 }) => {
            if (!Number.isInteger(hz) || hz < 10000 || hz > 200000 || ![1, 2, 4, 8, 16, 32].includes(width) ||
                !Number.isInteger(mask) || mask < 1 || mask > 0x3ffff || mask >= 2 ** width)
                throw new RangeError("Invalid capture stream configuration");
            const data = Buffer.alloc(width === 32 ? 9 : 7);
            data.writeUInt32LE(hz);
            if (width === 32) data.writeUInt32LE(mask, 4);
            else data.writeUInt16LE(mask, 4);
            data[data.length - 1] = width;
            await this.request(0x0620, data);
        },
        status: async () => {
            const data = await this.request(0x0621);
            if (data.length !== 18 || ![0, 1, 3].includes(data[0])) throw new Error("Invalid capture stream status");
            const divisor256 = data.readUInt32LE(6);
            return { state: data[0] === 0 ? "idle" : data[0] === 1 ? "running" : "overflow", width: data[1],
                sampleHz: divisor256 ? 256 * data.readUInt32LE(2) / divisor256 : 0,
                blocksRead: data.readUInt32LE(10), overruns: data.readUInt32LE(14) };
        },
        read: async () => {
            const data = await this.request(0x0622);
            if (!data.length) return null;
            if (data.length !== 516) throw new Error("Invalid capture stream block");
            return { sequence: data.readUInt32LE(), packed: data.subarray(4) };
        },
        cancel: async () => { await this.request(0x0623); }
    };

    timing = {
        /** @param {number[]} offsetsUs */
        start: async offsetsUs => {
            if (!Array.isArray(offsetsUs) || offsetsUs.length < 1 || offsetsUs.length > 16) {
                throw new RangeError("Expected 1-16 internal timing offsets");
            }
            const payload = Buffer.alloc(4 * offsetsUs.length);
            let previous = -1;
            for (const [index, offset] of offsetsUs.entries()) {
                if (!Number.isInteger(offset) || offset <= previous || offset > 1000000) {
                    throw new RangeError("Timing offsets must increase in the range 0-1000000 us");
                }
                payload.writeUInt32LE(offset, 4 * index);
                previous = offset;
            }
            await this.request(0x0500, payload);
        },
        read: async () => {
            const data = await this.request(0x0501);
            const [count, complete] = data;
            if (data.length < 2 || count > 16 || complete > count || data.length !== 2 + 16 * complete) {
                throw new Error("Invalid internal timing reply");
            }
            const samples = Array.from({ length: complete }, (_, index) => {
                const scheduledUs = data.readBigUInt64LE(2 + 16 * index);
                const servicedUs = data.readBigUInt64LE(10 + 16 * index);
                if (servicedUs < scheduledUs) throw new Error("Invalid internal timing sample");
                return { scheduledUs, servicedUs, latenessUs: servicedUs - scheduledUs };
            });
            return { count, complete, samples };
        },
        cancel: async () => { await this.request(0x0502); }
    };
}
