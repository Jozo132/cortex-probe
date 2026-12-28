import { test } from "node:test";
import assert from "node:assert/strict";
import { BekenRom } from "../src/debug/beken.js";
import { crc32 } from "../src/wire.js";
import { CortexProbe } from "../src/probe.js";

test("ROM reader handles fragmented packets and checks echoed addresses and page CRC", async () => {
    const data = Buffer.alloc(4096, 0x55);
    const crc = Buffer.alloc(4);
    crc.writeUInt32LE(~crc32(data) >>> 0);
    let receive;
    const rom = new BekenRom({
        onDisconnect() {},
        onData(cb) { receive = cb; },
        async write(packet) {
            assert.deepEqual([...packet.subarray(0, 3)], [1, 224, 252]);
            const long = packet[3] === 255;
            const op = packet[long ? 7 : 4];
            const body = packet.subarray(long ? 8 : 5);
            const payload = {
                0: Buffer.of(0), 3: Buffer.from("000080001c230700", "hex"),
                14: Buffer.from("009fc84016", "hex"),
                9: Buffer.concat([Buffer.of(0), body, data]), 16: crc,
            }[op];
            const n = payload.length + 1;
            const prefix = long ? [255, 1, 224, 252, 244, n & 255, n >> 8] : [n + 3, 1, 224, 252];
            receive(Buffer.of(0xff, 4));
            receive(Buffer.of(14, ...prefix, op || 1));
            receive(payload);
        },
    });
    await rom.link();
    assert.deepEqual(await rom.identify(), { chipId: 0x7231c, jedec: "c84016", flashBytes: 4194304 });
    assert.deepEqual(await rom.readPage(4096), data);
    crc[0] ^= 1;
    await assert.rejects(rom.readPage(0), /CRC/);
    await assert.rejects(rom.register(0x800004), /address mismatch/);
    await assert.rejects(rom.readPage(4194304), /Invalid flash page/);
});

test("An interrupted input sweep restores the original mode", async () => {
    const rom = new BekenRom({ onData() {}, onDisconnect() {} });
    rom.flashBytes = 4194304;
    let mode = 0x68;
    rom.register = async () => mode;
    rom.exchange = async (op, request) => {
        assert.equal(op, 1);
        assert.equal(request.readUInt32LE(), 0x802850);
        mode = request.readUInt32LE(4);
        return request;
    };
    await assert.rejects(rom.sweepInputs(async () => { throw new Error("Sample failed"); }), /Sample failed/);
    assert.equal(mode, 0x68);
});

test("JTAG-only fixture round trips independent pins without a UART route", async () => {
    const probe = new CortexProbe({ onData() {}, onDisconnect() {} });
    let wire;
    probe.request = async (cmd, payload) => {
        if (cmd === 0x127) wire = payload;
        return wire;
    };
    const fixture = { protocol: "jtag", interfaces: ["master", "cmsis-dap", "jtag"],
        jtag: { tms: 8, tck: 3, tdi: 0, tdo: 6 } };
    await probe.system.setFixture(fixture);
    assert.deepEqual([...wire.subarray(0, 8)], [2, 5, 11, 8, 3, 0, 6, 0]);
    const decoded = await probe.system.getFixture();
    assert.deepEqual(decoded.jtag, fixture.jtag);
    assert.equal(decoded.uart, undefined);
    await assert.rejects(probe.system.setFixture({ ...fixture, jtag: { ...fixture.jtag, tdo: 0 } }), /Invalid JTAG/);
});
