import test from "node:test";
import assert from "node:assert/strict";
import { createConnection } from "node:net";
import { once } from "node:events";
import { startGdbServer } from "../src/debug/rsp.js";
import { inspectDebugPolicy, openDebugTarget } from "../src/debug/target.js";
import { Stm32f103Debug } from "../src/debug/stm32f103.js";
import { N76e003Debug, N76e003Icp, openN76e003Ocd } from "../src/debug/n76e003.js";
import { ProbeError } from "../src/probe.js";
import { FLASH_BASE, FLASH_PAGE, imagePages, programFlash } from "../src/debug/flash.js";

function fakeTarget(events) {
    let halted = false;
    return {
        architecture: "riscv:rv32", feature: "org.gnu.gdb.riscv.cpu",
        registers: [{ name: "zero", size: 32 }],
        memoryMap: [{ type: "flash", start: 0, length: FLASH_PAGE * 2, physicalStart: FLASH_BASE, blockSize: FLASH_PAGE }],
        async isHalted() { return halted; },
        async halt() { halted = true; events.push("halt"); },
        async resume() { halted = false; events.push("resume"); },
        async reset() { halted = false; events.push("reset"); },
        async step() { events.push("step"); },
        async close() { events.push("release"); },
        async keepalive() {},
        async readRegister() { return 0x1234; },
        async writeRegister(index, value) { events.push({ index, value }); },
        async readMemory(address, length) { return Buffer.alloc(length, 0x7d); },
        async writeMemory(address, data) { events.push({ address, data }); },
        async program(pages) { events.push({ pages }); }
    };
}

function openFake(events) {
    return async () => {
        const target = fakeTarget(events);
        return { target, close: () => target.close() };
    };
}

function packet(body) {
    const encoded = [];
    for (const byte of Buffer.from(body)) {
        if ([35, 36, 42, 125].includes(byte)) encoded.push(125, byte ^ 32);
        else encoded.push(byte);
    }
    const checksum = (encoded.reduce((total, byte) => total + byte, 0) & 255).toString(16).padStart(2, "0");
    return Buffer.concat([Buffer.from("$"), Buffer.from(encoded), Buffer.from(`#${checksum}`)]);
}

async function client(port) {
    const socket = createConnection({ port, host: "127.0.0.1" });
    await once(socket, "connect");
    let received = "";
    socket.on("data", data => { received += data.toString("latin1"); });
    async function read(pattern) {
        while (!pattern.test(received)) await once(socket, "data");
        const response = received;
        received = "";
        return response;
    }
    return {
        socket, read,
        async send(body, { split = false } = {}) {
            const frame = packet(body);
            if (split) socket.write(frame.subarray(0, 3));
            socket.write(split ? frame.subarray(3) : frame);
            const reply = await read(/^\+\$[^#]*#[\da-f]{2}$/);
            return reply.slice(2, -3);
        }
    };
}

test("native adapter selection follows Master fixture and runtime capabilities", async () => {
    const fixture = { protocol: "wch-swio", interfaces: ["master"], dataPin: 4 };
    const capabilities = { wchSwio: true, swd: true };
    const probe = { system: { getFixture: async () => fixture, capabilities: async () => capabilities } };
    assert.equal((await inspectDebugPolicy(probe)).adapter.name, "Ch32v003Debug");
    fixture.protocol = "arm";
    assert.equal((await inspectDebugPolicy(probe)).adapter.name, "Stm32f103Debug");
    fixture.protocol = "nuvoton-icp";
    capabilities.nuvotonIcp = true;
    const icp = await inspectDebugPolicy(probe);
    assert.equal(icp.adapter, N76e003Icp);
    assert.equal(icp.programmingOnly, true);
    capabilities.nuvotonOcd = true;
    const ocd = await inspectDebugPolicy(probe);
    assert.equal(ocd.adapter, N76e003Debug);
    assert.ok(!ocd.programmingOnly);
    capabilities.nuvotonOcd = false;
    fixture.protocol = "arm";
    capabilities.swd = false;
    await assert.rejects(inspectDebugPolicy(probe), /No native debugger/);
    fixture.interfaces = ["cmsis-dap"];
    await assert.rejects(inspectDebugPolicy(probe), /must enable the Master/);
});

test("N76E003 writes only verified bounded pages and releases its ICP lease", async () => {
    const calls = [];
    let contents = Buffer.alloc(128, 0x11);
    const target = await N76e003Icp.open({
        async request(command, payload) {
            calls.push(command);
            if (command === 0x0430) return Buffer.from("5036fffeffffffda", "hex");
            assert.equal(payload.readUInt16LE(), 17408);
            if (command === 0x0431) return contents;
            if (command === 0x0432) contents = Buffer.alloc(128, 0xff);
            if (command === 0x0433) contents = Buffer.from(payload.subarray(2));
            return Buffer.alloc(0);
        },
        safety: { async release() { calls.push("release"); } }
    });
    assert.deepEqual(target.regions.ldrom, { start: 17408, length: 1024, blockSize: 128 });
    const pages = imagePages(Buffer.of(0x80, 0xfe), target.regions.ldrom);
    await target.program(pages);
    await target.program(pages);
    await target.close();
    await target.close();
    assert.deepEqual(calls, [0x0430, 0x0431, 0x0432, 0x0433, 0x0431, 0x0431, "release"]);
    await assert.rejects(target.readMemory(0, 1), /released/);
});

test("native N76E003 run control uses OCD commands and releases its session", async () => {
    const calls = [];
    const probe = {
        system: { capabilities: async () => ({ nuvotonOcd: true }) },
        async request(command, payload) {
            calls.push(command);
            if (command === 0x0436) assert.equal(payload.readUInt32LE(0), 5000);
            if (command === 0x0439) return Buffer.of(1, 0x23, 1);
            if (command === 0x043a) return Buffer.of(0, 0, 0);
            return Buffer.of(1, 0, 0);
        },
        safety: { async release() { calls.push("release"); } },
    };
    const target = await openN76e003Ocd(probe);
    assert.deepEqual(await target.state(), { state: "halted", pc: 0 });
    assert.deepEqual(await target.step(), { state: "halted", pc: 0x123 });
    assert.deepEqual(await target.resume(), { state: "running" });
    assert.deepEqual(await target.halt(), { state: "halted", pc: 0 });
    await target.close();
    await target.close();
    await assert.rejects(target.step(), /session released/);
    assert.deepEqual(calls, [0x0436, 0x0441, 0x0437, 0x0439, 0x043a, 0x0438, "release"]);
});

test("Cortex-M register and run control use the SWD memory adapter", async () => {
    const writes = [];
    const memory = {
        async write32(address, value) { writes.push([address, value]); },
        async read32(address) {
            if (address === 0xe000edf0) return 0x30000;
            if (address === 0xe000edf8) return 0x01000000;
            throw new RangeError("Unexpected register");
        }
    };
    const target = new Stm32f103Debug(memory, 65536, 0x410);
    await target.halt();
    assert.equal(await target.readRegister(16), 0x01000000);
    await target.step(0x08000001);
    await target.resume();
    assert.deepEqual(writes, [
        [0xe000edf0, 0xa05f0003], [0xe000edf4, 16],
        [0xe000edf8, 0x08000000], [0xe000edf4, 0x1000f], [0xe000edf0, 0xa05f0005],
        [0xe000edf0, 0xa05f0003], [0xe000edf0, 0xa05f0001]
    ]);
});

test("native selection permits legacy Master SWD only when the fixture command is unsupported", async () => {
    let status = 3;
    const capabilities = { swd: true };
    const probe = { system: {
        getFixture: async () => { throw new ProbeError(status, 0x0128); },
        capabilities: async () => capabilities,
        getPinoutRoutes: async () => ({ swdio: 16, swclk: 17 })
    } };
    const { fixture, adapter } = await inspectDebugPolicy(probe);
    assert.equal(adapter, Stm32f103Debug);
    assert.deepEqual(fixture, { protocol: "arm", interfaces: ["master"], dataPin: 16, clockPin: 17 });
    status = 4;
    await assert.rejects(inspectDebugPolicy(probe), { status: 4 });
    status = 3;
    capabilities.wchSwio = true;
    await assert.rejects(inspectDebugPolicy(probe), { status: 3 });
});

test("RSP checksum, fragmented and binary packets, continue interrupt and idempotent detach", { timeout: 5000 }, async () => {
    const events = [];
    const server = await startGdbServer(openFake(events), { port: 0, log: () => {} });
    const connection = await client(server.port);
    const { socket } = connection;
    try {
        socket.write("$g#00");
        assert.equal(await connection.read(/^-$/), "-");
        assert.match(await connection.send("qSupported", { split: true }), /qXfer:features:read\+/);
        assert.match(await connection.send("qXfer:memory-map:read::0,100"), /type="rom"/);
        assert.equal(await connection.send("g"), "34120000");
        assert.equal(await connection.send("m0,3"), "7d7d7d");
        assert.equal(await connection.send("P0=78563412"), "OK");
        const data = Buffer.from([35, 36, 42, 125, 3, 0xff]);
        assert.equal(await connection.send(Buffer.concat([Buffer.from("X20000000,6:"), data])), "OK");
        assert.equal(await connection.send("M20000000,1:ab1"), "E01");
        assert.equal(await connection.send("vFlashErase:0,400"), "");
        assert.equal(await connection.send("qRcmd,72657365742068616c74"), "OK");
        assert.equal(await connection.send("vCont?"), "vCont;c;C;s;S");
        assert.equal(await connection.send("vCont;S02:1;c"), "E01");
        assert.equal(await connection.send("vCont;s:1;c"), "S05");
        assert.equal(await connection.send("vCont;S00:1;c"), "S05");
        socket.write(packet("vCont;C00"));
        socket.write(Buffer.of(3));
        assert.match(await connection.read(/^\+\$S02#[\da-f]{2}$/), /S02/);
        assert.equal(await connection.send("D"), "OK");
        assert.equal(await connection.send("D"), "OK");
        socket.end();
        await once(socket, "close");
    } finally { await server.close(); }
    assert.deepEqual(events, ["halt", { index: 0, value: 0x12345678 }, { address: 0x20000000, data: Buffer.from("#$*}\x03\xff", "latin1") },
        "reset", "halt", "step", "step", "resume", "halt", "resume", "release"]);
});

test("RSP flash stages canonical pages, verifies erase coverage and discards an unfinished transaction", { timeout: 5000 }, async () => {
    const events = [];
    const server = await startGdbServer(openFake(events), { port: 0, flash: true, log: () => {} });
    try {
        const connection = await client(server.port);
        assert.match(await connection.send("qXfer:memory-map:read::0,100"), /blocksize/);
        assert.equal(await connection.send("vFlashErase:0,401"), "E01");
        assert.equal(await connection.send("vFlashErase:0,800"), "OK");
        assert.equal(await connection.send(Buffer.concat([Buffer.from("vFlashWrite:3ff:"), Buffer.of(0x24, 0x7d)])), "OK");
        assert.equal(await connection.send("vFlashDone"), "OK");
        assert.equal(await connection.send("vFlashErase:0,400"), "OK");
        assert.equal(await connection.send("D"), "OK");
        const [{ pages }] = events.filter(event => event.pages);
        assert.equal(pages.size, 2);
        assert.equal(pages.get(FLASH_BASE)[FLASH_PAGE - 1], 0x24);
        assert.equal(pages.get(FLASH_BASE + FLASH_PAGE)[0], 0x7d);
        assert.equal(pages.get(FLASH_BASE)[0], 0xff);
    } finally { await server.close(); }
    assert.equal(events.filter(event => event.pages).length, 1);
});

test("RSP releases a failed flash session with the target halted", { timeout: 5000 }, async () => {
    const events = [];
    const server = await startGdbServer(async () => {
        const target = fakeTarget(events);
        target.program = async () => { throw new Error("flash verification failed"); };
        return { target, close: () => target.close() };
    }, { port: 0, flash: true, log: () => {} });
    try {
        const connection = await client(server.port);
        assert.equal(await connection.send("vFlashErase:0,400"), "OK");
        assert.equal(await connection.send("vFlashDone"), "E01");
        assert.equal(await connection.send("vCont;c"), "E01");
        assert.equal(await connection.send("qRcmd,72657365742068616c74"), "E01");
        assert.equal(await connection.send("D"), "E01");
    } finally { await server.close(); }
    assert.deepEqual(events, ["halt", "release"]);
});

test("RSP cancels an active flash program on client disconnect", { timeout: 5000 }, async () => {
    const events = [];
    let begin;
    const started = new Promise(resolve => { begin = resolve; });
    const server = await startGdbServer(async () => {
        const target = fakeTarget(events);
        target.program = async (pages, { signal }) => {
            const aborted = once(signal, "abort");
            begin();
            await aborted;
            events.push("cancelled");
            signal.throwIfAborted();
        };
        return { target, close: () => target.close() };
    }, { port: 0, flash: true, log: () => {} });
    try {
        const connection = await client(server.port);
        assert.equal(await connection.send("vFlashErase:0,400"), "OK");
        connection.socket.write(packet("vFlashDone"));
        await started;
        connection.socket.end();
        await once(connection.socket, "close");
    } finally { await server.close(); }
    assert.deepEqual(events, ["halt", "cancelled", "release"]);
});

function flashFixture({ fail = false, corrupt = false } = {}) {
    const control = 0x40022010, status = 0x4002200c;
    const values = new Map([[control, 0x80], [status, 0]]);
    const contents = Buffer.alloc(FLASH_PAGE * 2, 0x5a);
    const writes = [];
    const memory = {
        async read32(address) { return values.get(address) ?? 0; },
        async readMemory(address, length) { return Buffer.from(contents.subarray(address - FLASH_BASE, address - FLASH_BASE + length)); },
        async write32(address, value) {
            writes.push([address, value]);
            if (address === status) values.set(status, values.get(status) & ~value);
            else values.set(address, value);
            if (address === 0x40022004 && value === 0xcdef89ab) values.set(control, 0);
            if (address === control && value === 0x42) {
                const offset = values.get(0x40022014) - FLASH_BASE;
                contents.fill(0xff, offset, offset + FLASH_PAGE);
                values.set(status, 0x20);
            }
        },
        async write16(address, value) {
            assert.equal(values.get(control), 1);
            contents.writeUInt16LE(corrupt ? value ^ 1 : value, address - FLASH_BASE);
            values.set(status, fail ? 0x10 : 0x20);
        }
    };
    return { memory, contents, writes, control, options: { flashSize: contents.length, checkPower: async () => {} } };
}

test("native flash constrains erasure, verifies readback and relocks on success and failures", async () => {
    const image = Buffer.of(1, 2, 3);
    const geometry = { start: FLASH_BASE, length: FLASH_PAGE * 2, blockSize: FLASH_PAGE };
    const good = flashFixture();
    await programFlash(good.memory, imagePages(image, geometry), good.options);
    assert.deepEqual(good.contents.subarray(0, 4), Buffer.of(1, 2, 3, 0xff));
    assert(good.contents.subarray(4, FLASH_PAGE).every(value => value === 0xff));
    assert(good.contents.subarray(FLASH_PAGE).every(value => value === 0x5a));
    assert.equal(await good.memory.read32(good.control), 0x80);
    for (const options of [{ fail: true }, { corrupt: true }]) {
        const bad = flashFixture(options);
        await assert.rejects(programFlash(bad.memory, imagePages(image, geometry), bad.options), /failed/);
        assert.equal(await bad.memory.read32(bad.control), 0x80);
    }
    const invalid = flashFixture();
    await assert.rejects(programFlash(invalid.memory, new Map([[FLASH_BASE - FLASH_PAGE, Buffer.alloc(FLASH_PAGE)]]), invalid.options), /Invalid flash page/);
    assert.deepEqual(invalid.writes, []);
});

test("Cortex-M BPU/FPB hardware breakpoints program comparators, enforce limits, and clear on detach", { timeout: 5000 }, async () => {
    const writes = [];
    const memory = {
        async read32() { return 0x20000; },
        async write32(address, value) { writes.push([address, value >>> 0]); },
        async close() {}
    };
    const target = new Stm32f103Debug(memory, 32768, 0x10016443, { id: "stm32c011", ramSize: 6144, maxBreakpoints: 2 });
    await target.setBreakpoint(0x08001000);
    await target.setBreakpoint(0x08001002);
    assert.deepEqual(writes, [
        [0xe0002000, 3],
        [0xe0002008, (1 << 30 | 0x08001000 | 1) >>> 0],
        [0xe0002000, 3],
        [0xe000200c, (2 << 30 | 0x08001000 | 1) >>> 0]
    ]);
    await assert.rejects(target.setBreakpoint(0x08001004), /2 hardware breakpoint slots/);
    await assert.rejects(target.setBreakpoint(0x20000100), /code-region address/);
    await target.removeBreakpoint(0x08001000);
    await target.removeBreakpoint(0x08001002);
    assert.deepEqual(writes.slice(-3), [[0xe0002008, 0], [0xe000200c, 0], [0xe0002000, 2]]);

    // Verify RSP Z1/z1 + hwbreak+ advertisement + clearBreakpoints on detach
    const events = [];
    const server = await startGdbServer(async () => {
        const fake = fakeTarget(events);
        const active = new Set();
        fake.setBreakpoint = async addr => { active.add(addr); events.push(`bp+0x${addr.toString(16)}`); };
        fake.removeBreakpoint = async addr => { active.delete(addr); events.push(`bp-0x${addr.toString(16)}`); };
        fake.clearBreakpoints = async () => { active.clear(); events.push("bp-clear"); };
        return { target: fake, close: () => fake.close() };
    }, { port: 0, log: () => {} });
    try {
        const connection = await client(server.port);
        const supported = await connection.send("qSupported:swbreak+;hwbreak+");
        assert.match(supported, /hwbreak\+/);
        assert.equal(await connection.send("Z1,8001002,2"), "OK");
        assert.equal(await connection.send("Z0,8001002,2"), "");
        assert.equal(await connection.send("z1,8001002,2"), "OK");
        assert.equal(await connection.send("D"), "OK");
        connection.socket.end();
    } finally { await server.close(); }
    assert.deepEqual(events, ["halt", "bp+0x8001002", "bp-0x8001002", "bp-clear", "resume", "release"]);
});

test("openDebugTarget autoSwap delegates natively to the RP2350 kernel flag", async () => {
    let kernelAutoSwap = false;
    let kernelSwapped = false;
    let hasCapability = true;
    const probe = {
        system: {
            capabilities: async () => ({ nuvotonIcp: true, autoSwap: hasCapability }),
            getFixture: async () => ({
                protocol: "nuvoton-icp",
                interfaces: ["master"],
                dataPin: kernelSwapped ? 17 : 16,
                clockPin: kernelSwapped ? 16 : 17,
                resetPin: 15,
            }),
            setAutoSwap: async enabled => {
                kernelAutoSwap = !!enabled;
                return { enabled: kernelAutoSwap, swapped: kernelSwapped };
            },
            getAutoSwap: async () => ({ enabled: kernelAutoSwap, swapped: kernelSwapped }),
        },
        safety: { release: async () => {} },
        request: async cmd => {
            if (cmd === 0x0430) {
                if (kernelAutoSwap && !kernelSwapped) {
                    kernelSwapped = true;
                }
                if (kernelSwapped) return Buffer.from("5036fffeffffffda", "hex");
                return Buffer.alloc(8, 0xff);
            }
            return Buffer.alloc(0);
        },
    };

    // 1. Without autoSwap, kernel does not swap
    await assert.rejects(openDebugTarget(probe, { autoSwap: false }), /Invalid N76E003 ICP/);
    assert.equal(kernelSwapped, false);

    // 2. With autoSwap, host sets native RP2350 kernel flag; kernel swaps and retains in session
    const target = await openDebugTarget(probe, { autoSwap: true });
    assert.equal(kernelAutoSwap, true);
    assert.equal(target.pinsSwapped, true);
    await target.close();

    // 3. Subsequent open succeeds immediately using kernel's session-retained orientation
    const nextTarget = await openDebugTarget(probe, { autoSwap: false });
    assert.equal(kernelSwapped, true);
    await nextTarget.close();

    // 4. Rejects clearly when connected to older firmware lacking native kernel autoSwap
    hasCapability = false;
    await assert.rejects(openDebugTarget(probe, { autoSwap: true }), /native RP2350 kernel auto-swap/);
});

test("N76E003 debug target keeps the lease alive, reads CODE through OCD and allocates eight breakpoints", async () => {
    const requests = [];
    let keepalives = 0;
    const probe = {
        system: { capabilities: async () => ({ nuvotonOcd: true }) },
        request: async (opcode, payload) => {
            requests.push(opcode);
            if (opcode === 0x0436 || opcode === 0x0437) return Buffer.of(1, 0x34, 0x12);
            if (opcode === 0x043f) return Buffer.alloc(payload.readUInt16LE(2), 0xa5);
            return Buffer.alloc(0);
        },
        safety: { keepalive: async () => { keepalives++; }, release: async () => {} },
    };
    const target = new N76e003Debug(probe, { part: 0x3650, company: 0xda, configuration: Buffer.alloc(5, 0xff),
        locked: false, ocdEnabled: true, flash: { start: 0, length: 17408, blockSize: 128 }, regions: {}, memoryMap: [] });
    await target.keepalive();
    assert.equal(keepalives, 1);
    assert.deepEqual([...await target.readMemory(0, 4)], [0xa5, 0xa5, 0xa5, 0xa5]);
    assert.ok(!requests.includes(0x0430), "CODE inspection must not enter ICP");
    await assert.rejects(target.readMemory(17408, 4), /use readFlashIcp/);
    for (let address = 0x10; address < 0x10 + 8; address++) await target.setBreakpoint(address);
    await assert.rejects(target.setBreakpoint(0x100), /in use/);
    await target.removeBreakpoint(0x12);
    assert.equal(await target.setBreakpoint(0x100), 2);
    await assert.rejects(target.writeRegisters({ acc: 1, pc: 0xffff }), RangeError);
    await target.close();
    await assert.rejects(target.keepalive(), /released/);
});

test("GDB/RSP handles 8051 8-bit/16-bit P and atomic G register writes and odd-address hardware breakpoints", async () => {
    const regs = { pc: 0x0003, psw: 0, sp: 7, b: 0, acc: 0, dpl: 0, dph: 0, r0: 0, r1: 0, r2: 0, r3: 0, r4: 0, r5: 0, r6: 0, r7: 0 };
    const bps = new Set();
    let keepalives = 0;
    const probe = {
        system: { capabilities: async () => ({ nuvotonOcd: true }) },
        request: async (opcode, payload) => {
            if (opcode === 0x0436 || opcode === 0x0437 || opcode === 0x0438) return Buffer.of(1, regs.pc & 0xff, regs.pc >> 8, 0x10);
            if (opcode === 0x043a) return Buffer.of(0, 0, 0);
            if (opcode === 0x043b) {
                const order = ["psw", "sp", "b", "acc", "dpl", "dph", "r0", "r1", "r2", "r3", "r4", "r5", "r6", "r7"];
                return Buffer.from([regs.pc & 0xff, regs.pc >> 8, ...order.map(k => regs[k])]);
            }
            if (opcode === 0x043e) {
                const order = ["psw", "sp", "b", "acc", "dpl", "dph", "r0", "r1", "r2", "r3", "r4", "r5", "r6", "r7"];
                regs[order[payload[0]]] = payload[1];
                return Buffer.alloc(0);
            }
            if (opcode === 0x0442) { regs.pc = payload.readUInt16LE(0); return Buffer.alloc(0); }
            if (opcode === 0x0440) { bps.add(payload.readUInt16LE(1)); return Buffer.alloc(0); }
            if (opcode === 0x0441) return Buffer.alloc(0);
            return Buffer.alloc(0);
        },
        safety: { keepalive: async () => { keepalives++; }, release: async () => {} },
    };
    const target = new N76e003Debug(probe, { part: 0x3650, company: 0xda, configuration: Buffer.alloc(5, 0xff),
        locked: false, ocdEnabled: true, flash: { start: 0, length: 17408, blockSize: 128 }, regions: {}, memoryMap: [] });
    const { startGdbServer } = await import("../src/debug/rsp.js");
    const net = await import("node:net");
    const server = await startGdbServer(async () => ({ target, close: () => target.close() }), { port: 0 });
    const send = (sock, body) => new Promise(resolve => {
        let buf = "";
        const onData = chunk => {
            buf += chunk.toString("latin1");
            const m = /\$([^#]*)#[\da-f]{2}/i.exec(buf);
            if (m) { sock.off("data", onData); resolve(m[1]); }
        };
        sock.on("data", onData);
        const csum = ([...Buffer.from(body)].reduce((a, b) => a + b, 0) & 255).toString(16).padStart(2, "0");
        sock.write(`$${body}#${csum}`);
    });
    const sock = net.createConnection({ host: "127.0.0.1", port: server.port });
    await new Promise(r => sock.once("connect", r));
    try {
        assert.match(await send(sock, "qSupported"), /hwbreak\+/);
        assert.equal(await send(sock, "P0=1201"), "OK");
        assert.equal(regs.pc, 0x0112);
        assert.equal(await send(sock, "P4=5a"), "OK");
        assert.equal(regs.acc, 0x5a);
        assert.equal(await send(sock, "P4=1234"), "E01"); // wrong size for 8-bit register
        // Atomic G write with invalid PC (0xffff) must not modify ACC
        assert.equal(await send(sock, "Gffff" + "11".repeat(14)), "E01");
        assert.equal(regs.acc, 0x5a);
        // Valid G write
        assert.equal(await send(sock, "G3400" + "080700aa11220102030405060708"), "OK");
        assert.equal(regs.pc, 0x0034);
        assert.equal(regs.psw, 0x08);
        assert.equal(regs.acc, 0xaa);
        // Odd-address 1-byte hardware breakpoint
        assert.equal(await send(sock, "Z1,3,1"), "OK");
        assert.equal(await send(sock, "z1,3,1"), "OK");
        assert.equal(await send(sock, "D"), "OK");
    } finally {
        sock.destroy();
        await server.close();
    }
});

test("parseSdccCdb resolves functions, global symbols, and C source lines", async () => {
    const { parseSdccCdb } = await import("../src/debug/sdcc-cdb.js");
    const sample = [
        "M:main",
        "S:G$g_counter$0_0$0({1}SC:U),E,0,0",
        "S:G$x_buf$0_0$0({4}DA4d,SC:U),F,0,0",
        "S:G$update_state$0_0$0({2}DF,SV:S),C,0,0",
        "L:G$g_counter$0_0$0:8",
        "L:G$x_buf$0_0$0:1",
        "L:G$update_state$0$0:72",
        "L:C$main.c$12$1_0$4:72",
        "L:C$main.c$13$1_0$4:75",
    ].join("\n");
    const cdb = parseSdccCdb(sample);
    assert.equal(cdb.functions.get("update_state"), 0x72);
    assert.deepEqual(cdb.symbols.get("g_counter"), { name: "g_counter", size: 1, space: "DATA", address: 8 });
    assert.deepEqual(cdb.symbols.get("x_buf"), { name: "x_buf", size: 4, space: "XDATA", address: 1 });
    assert.equal(cdb.addressForLine("main.c", 13), 0x75);
    assert.deepEqual(cdb.sourceForAddress(0x74), { file: "main.c", line: 12, address: 0x72 });
});
