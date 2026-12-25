import { createServer } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { inRange } from "./flash.js";

const PACKET = 4096;
const MAX_PENDING = 8;
const hex = /^[\da-f]+$/i;
const needsEscape = byte => byte === 35 || byte === 36 || byte === 42 || byte === 125;
const sum = bytes => (bytes.reduce((total, byte) => total + byte, 0) & 255).toString(16).padStart(2, "0");

function frame(reply) {
    const encoded = [];
    for (const byte of Buffer.from(reply)) {
        if (needsEscape(byte)) encoded.push(125, byte ^ 32);
        else encoded.push(byte);
    }
    const body = Buffer.from(encoded);
    return Buffer.concat([Buffer.from("$"), body, Buffer.from(`#${sum(body)}`)]);
}

class Receiver {
    packet = [];
    checksum = "";
    state = "idle";
    escaped = false;

    feed(data, onPacket, onControl) {
        for (const byte of data) {
            if (this.state === "idle") {
                if (byte === 36) {
                    this.packet = [];
                    this.state = "data";
                    this.escaped = false;
                } else onControl(byte);
            } else if (this.state === "data") {
                if (byte === 35 && !this.escaped) {
                    this.state = "checksum";
                    this.checksum = "";
                } else {
                    this.packet.push(byte);
                    this.escaped = byte === 125 && !this.escaped;
                    if (this.packet.length > PACKET) throw new RangeError("RSP packet too large");
                }
            } else {
                this.checksum += String.fromCharCode(byte);
                if (this.checksum.length !== 2) continue;
                this.state = "idle";
                if (this.checksum.toLowerCase() !== sum(this.packet)) {
                    onControl(0);
                    continue;
                }
                const decoded = [];
                for (let index = 0; index < this.packet.length; index++) {
                    const value = this.packet[index];
                    if (value === 125) decoded.push(this.packet[++index] ^ 32);
                    else decoded.push(value);
                }
                onPacket(Buffer.from(decoded));
            }
        }
    }
}

function registerHex(register, value) {
    if (value === null) return "x".repeat(register.size / 4);
    const bytes = Buffer.alloc(register.size / 8);
    bytes.writeUIntLE(value, 0, bytes.length);
    return bytes.toString("hex");
}

class DebugSession {
    constructor(target, close, flash) {
        this.target = target;
        this.close = close;
        this.flash = flash && typeof target.program === "function";
        this.pages = new Map();
        this.detached = false;
        this.interrupted = false;
        this.flashFailed = false;
        this.stopReply = "S05";
        this.numbers = new Map();
        let number = 0;
        const registers = target.registers.map((register, index) => {
            number = register.number ?? number;
            this.numbers.set(number, index);
            return `<reg name="${register.name}" bitsize="${register.size}" regnum="${number++}"${register.type ? ` type="${register.type}"` : ""}/>`;
        });
        this.description = `<?xml version="1.0"?><!DOCTYPE target SYSTEM "gdb-target.dtd"><target><architecture>${target.architecture}</architecture><feature name="${target.feature}">${registers.join("")}</feature></target>`;
        this.memoryMap = `<memory-map>${target.memoryMap.map(({ type, start, length, blockSize }) => {
            const region = `start="0x${start.toString(16)}" length="0x${length.toString(16)}"`;
            if (!this.flash && type === "flash") return `<memory type="rom" ${region}/>`;
            if (type !== "flash") return `<memory type="${type}" ${region}/>`;
            return `<memory type="flash" ${region}><property name="blocksize">0x${blockSize.toString(16)}</property></memory>`;
        }).join("")}</memory-map>`;
    }

    detach() {
        return this.releasing ??= this.#detach();
    }

    async #detach() {
        try {
            if (typeof this.target.clearBreakpoints === "function") await this.target.clearBreakpoints();
            if (!this.flashFailed && await this.target.isHalted()) await this.target.resume();
        } finally {
            this.detached = true;
            await this.close();
        }
    }

    async packet(bytes, signal) {
        const packet = bytes.toString("latin1");
        const target = this.target;
        if (packet === "D") {
            if (this.flashFailed) return "E01";
            await this.detach();
            return "OK";
        }
        if (this.detached) return "";
        if (packet === "?") return this.stopReply;
        if (/^qSupported(?::|$)/.test(packet)) {
            const hwbreak = typeof target.setBreakpoint === "function" ? ";hwbreak+" : "";
            return `PacketSize=1000;qXfer:features:read+;qXfer:memory-map:read+;vContSupported+${hwbreak}`;
        }
        if (packet === "qfThreadInfo") return "m1";
        if (packet === "qsThreadInfo") return "l";
        if (packet === "qC") return "QC1";
        if (/^H[gc](?:-1|0|1)$/.test(packet) || packet === "T1") return "OK";
        const monitor = /^qRcmd,((?:[\da-f]{2})+)$/i.exec(packet);
        if (monitor) {
            if (Buffer.from(monitor[1], "hex").toString("latin1") !== "reset halt") return "";
            if (this.flashFailed) return "E01";
            await target.reset();
            await target.halt();
            this.stopReply = "S05";
            return "OK";
        }
        const xfer = /^qXfer:(features:read:target\.xml|memory-map:read:):([\da-f]+),([\da-f]+)$/i.exec(packet);
        if (xfer) {
            const source = xfer[1].startsWith("features") ? this.description : this.memoryMap;
            const offset = parseInt(xfer[2], 16);
            const end = offset + Math.min(parseInt(xfer[3], 16), PACKET - 1);
            return (end < source.length ? "m" : "l") + source.slice(offset, end);
        }
        if (packet === "g") {
            const values = [];
            for (const [index, register] of target.registers.entries()) {
                values.push(registerHex(register, await target.readRegister(index)));
            }
            return values.join("");
        }
        if (packet[0] === "p" && hex.test(packet.slice(1))) {
            const index = this.numbers.get(parseInt(packet.slice(1), 16));
            return index === undefined ? "E01" : registerHex(target.registers[index], await target.readRegister(index));
        }
        const regWrite = /^P([\da-f]+)=([\da-f]+)$/i.exec(packet);
        if (regWrite) {
            const index = this.numbers.get(parseInt(regWrite[1], 16));
            if (index === undefined) return "E01";
            const register = target.registers[index];
            if (regWrite[2].length !== register.size / 4) return "E01";
            try {
                await target.writeRegister(index, Buffer.from(regWrite[2], "hex").readUIntLE(0, register.size / 8));
                return "OK";
            } catch {
                return "E01";
            }
        }
        if (packet[0] === "G") {
            const payload = packet.slice(1);
            const expectedLen = target.registers.reduce((total, reg) => total + reg.size / 4, 0);
            if (payload.length !== expectedLen || (expectedLen && !hex.test(payload))) return "E01";
            const parsed = [];
            let offset = 0;
            for (const register of target.registers) {
                const chars = register.size / 4;
                const value = Buffer.from(payload.slice(offset, offset + chars), "hex").readUIntLE(0, register.size / 8);
                parsed.push([register.name, value]);
                offset += chars;
            }
            try {
                if (typeof target.writeRegisters === "function") {
                    await target.writeRegisters(Object.fromEntries(parsed));
                } else {
                    for (const [index, [, value]] of parsed.entries()) await target.writeRegister(index, value);
                }
                return "OK";
            } catch {
                return "E01";
            }
        }
        const memory = /^([mMX])([\da-f]+),([\da-f]+)(?::([\s\S]*))?$/i.exec(packet);
        if (memory) {
            const [, command, addr, size, payload] = memory;
            const address = parseInt(addr, 16), length = parseInt(size, 16);
            if (!inRange(address, length, 0, 0x100000000) || length > (PACKET - 1) / 2) return "E01";
            if (command === "m" && payload === undefined) return (await target.readMemory(address, length)).toString("hex");
            if (payload === undefined || !["M", "X"].includes(command)) return "E01";
            if (command === "M" && (payload.length !== length * 2 || (length && !hex.test(payload)))) return "E01";
            const data = Buffer.from(payload, command === "M" ? "hex" : "latin1");
            if (data.length !== length) return "E01";
            await target.writeMemory(address, data);
            return "OK";
        }
        const bp = /^([Zz])([0-4]),([\da-f]+),([\da-f]+)$/i.exec(packet);
        if (bp) {
            if (bp[2] !== "1" || typeof target.setBreakpoint !== "function") return "";
            const address = parseInt(bp[3], 16), kind = parseInt(bp[4], 16);
            if (!inRange(address, 2, 0, 0x100000000) || (target.architecture !== "8051" && (address & 1)) || ![1, 2, 4].includes(kind)) return "E01";
            try {
                if (bp[1] === "Z") await target.setBreakpoint(address, kind);
                else await target.removeBreakpoint(address);
                return "OK";
            } catch {
                return "E01";
            }
        }
        if (packet === "vCont?") return "vCont;c;C;s;S";
        const move = /^([cs])([\da-fA-F]+)?$/.exec(packet);
        const verbose = /^vCont;([cs]|[CS][\da-fA-F]{2})(?::(?:1|0|-1)(?:;c)?)?$/.exec(packet);
        if (move || verbose) {
            if (this.flashFailed) return "E01";
            const action = move?.[1] ?? verbose[1];
            // Bare-metal targets can resume without delivering a process signal.
            if (action.length > 1 && action.slice(1) !== "00") return "E01";
            const address = move?.[2] === undefined ? undefined : parseInt(move[2], 16);
            if (address !== undefined && !inRange(address, 1, 0, 0x100000000)) return "E01";
            if (action[0].toLowerCase() === "s") {
                await target.step(address);
                return this.stopReply = "S05";
            }
            await target.resume(address);
            while (!signal.aborted && !this.interrupted && !(await target.isHalted())) await sleep(20);
            if (signal.aborted) return "";
            if (this.interrupted) {
                this.interrupted = false;
                await target.halt();
                return this.stopReply = "S02";
            }
            return this.stopReply = "S05";
        }
        if (this.flash && packet.startsWith("vFlash")) {
            try { return await this.flashPacket(packet, signal); }
            catch (error) {
                this.pages.clear();
                throw error;
            }
        }
        return "";
    }

    flashAddress(address, length) {
        const region = this.target.memoryMap.find(region => region.type === "flash" &&
            inRange(address, length, region.start, region.length));
        if (!region || !length) throw new RangeError("Invalid GDB flash address range");
        return { start: (region.physicalStart ?? region.start) + address - region.start, blockSize: region.blockSize };
    }

    async flashPacket(packet, signal) {
        const erase = /^vFlashErase:([\da-f]+),([\da-f]+)$/i.exec(packet);
        if (erase) {
            const length = parseInt(erase[2], 16);
            const { start, blockSize } = this.flashAddress(parseInt(erase[1], 16), length);
            if (start % blockSize || length % blockSize) throw new RangeError("GDB flash erase must be page-aligned");
            for (let page = start; page < start + length; page += blockSize) {
                if (!this.pages.has(page)) this.pages.set(page, Buffer.alloc(blockSize, 0xff));
            }
            return "OK";
        }
        const write = /^vFlashWrite:([\da-f]+):([\s\S]+)$/i.exec(packet);
        if (write) {
            const data = Buffer.from(write[2], "latin1");
            const { start, blockSize } = this.flashAddress(parseInt(write[1], 16), data.length);
            for (let offset = 0; offset < data.length;) {
                const address = start + offset;
                const base = address - address % blockSize;
                const page = this.pages.get(base);
                if (!page) throw new RangeError("GDB flash write has no matching erase");
                offset += data.copy(page, address - base, offset);
            }
            return "OK";
        }
        if (packet === "vFlashDone" && this.pages.size) {
            this.flashFailed = true;
            const pages = this.pages;
            this.pages = new Map();
            await this.target.program(pages, { signal });
            this.flashFailed = false;
            return "OK";
        }
        return "E01";
    }
}

async function serveClient(socket, openClient, options, onDone) {
    const stop = new AbortController();
    const receiver = new Receiver();
    let session, client, chain = Promise.resolve(), pending = 0, lastReply, timer;
    function send(data) {
        if (!socket.destroyed) socket.write(data);
    }
    function reply(data) {
        lastReply = frame(data);
        send(lastReply);
    }
    function enqueue(operation) {
        if (pending >= MAX_PENDING) return socket.destroy(new Error("Too many pending RSP packets"));
        pending++;
        chain = chain.then(async () => {
            if (!stop.signal.aborted) await operation();
        }).catch(error => socket.destroy(error)).finally(() => { pending--; });
    }

    socket.pause();
    socket.on("error", options.log);
    socket.once("close", async () => {
        stop.abort();
        clearInterval(timer);
        try {
            await chain.catch(options.log);
            if (session) await session.detach();
            else if (client) await client.close();
        } catch (error) {
            options.log(error);
        } finally {
            onDone();
        }
    });
    try {
        chain = (async () => {
            client = await openClient();
            if (stop.signal.aborted) return;
            session = new DebugSession(client.target, client.close, options.flash);
            await client.target.halt();
        })();
        await chain;
        if (stop.signal.aborted) return;
        socket.on("data", data => {
            try {
                receiver.feed(data, packet => {
                    send("+");
                    enqueue(async () => {
                        try { reply(await session.packet(packet, stop.signal)); }
                        catch (error) {
                            options.log(error);
                            reply("E01");
                        }
                    });
                }, control => {
                    if (control === 3 && !session.detached) {
                        if (pending) session.interrupted = true;
                        else enqueue(async () => {
                            await client.target.halt();
                            reply(session.stopReply = "S02");
                        });
                    }
                    if (control === 45 && lastReply) send(lastReply);
                    if (control === 0) send("-");
                });
            } catch (error) { socket.destroy(error); }
        });
        timer = setInterval(() => {
            if (!pending && !session.detached) enqueue(() => client.target.keepalive());
        }, 5000);
        socket.resume();
    } catch (error) { socket.destroy(error); }
}

export async function startGdbServer(openClient, { port = 3333, flash = false, log = console.error } = {}) {
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new RangeError("Invalid GDB port");
    let active;
    const server = createServer(socket => {
        if (active) return socket.destroy();
        let resolve;
        const done = new Promise(finish => { resolve = finish; });
        active = { socket, done };
        void serveClient(socket, openClient, { flash, log }, () => {
            active = undefined;
            resolve();
        });
    });
    await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", resolve);
    });
    return {
        port: server.address().port,
        async close() {
            const client = active;
            const closing = new Promise((resolve, reject) => {
                server.close(error => error ? reject(error) : resolve());
            });
            client?.socket.destroy();
            await Promise.all([closing, client?.done]);
        }
    };
}
