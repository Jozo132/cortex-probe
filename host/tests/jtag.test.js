import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { JtagTransport } from "../src/index.js";
import { decodeJtagIds } from "../src/jtag.js";

test("Profile A matches RM0008 TAP IDs in TDO-first order", async () => {
    const profile = JSON.parse(await readFile(new URL("../targets/blue-pill-rp2350a.json", import.meta.url), "utf8"));
    const { tdoFirst } = profile.jtag;
    assert.deepEqual(tdoFirst.map(({ name, irBits }) => [name, irBits]), [["cortex-m3", 4], ["boundary", 5]]);
    const match = (first, second) => {
        const capture = Buffer.alloc(8);
        capture.writeUInt32LE(first);
        capture.writeUInt32LE(second, 4);
        return decodeJtagIds(capture, tdoFirst).map(tap => tap.matches);
    };
    assert.deepEqual(match(0x3ba00477, 0x06410041), [true, true]);
    assert.deepEqual(match(0x3ba00477, 0x16410041), [true, true]);
    assert.deepEqual(match(0x3ba00477, 0x04100041), [true, false]);
    assert.deepEqual(match(0x06410041, 0x3ba00477), [false, false]);
});

function fixture() {
    const model = { owned: false, releases: 0, clocks: [], capture: null, options: null };
    return { model, probe: {
        system: { async capabilities() { return { jtagPioClock: true }; } },
        async request(command, payload) {
            if (command === 0x0410) {
                assert.equal(model.owned, false, "debug pins already owned");
                model.options = Buffer.from(payload);
                model.owned = true;
                return Buffer.alloc(0);
            }
            assert.equal(command, 0x0411);
            assert.equal(model.owned, true);
            const descriptor = payload[1];
            const count = (descriptor & 63) || 64, tms = Number(Boolean(descriptor & 64));
            const output = Buffer.alloc(descriptor & 128 ? Math.ceil(count / 8) : 0);
            for (let index = 0; index < count; index++) {
                const tdi = (payload[2 + (index >> 3)] >> (index & 7)) & 1;
                model.clocks.push({ tms, tdi, capture: output.length > 0 });
                if (output.length) {
                    const tdo = model.capture ? model.capture.shift() : tdi;
                    output[index >> 3] |= tdo << (index & 7);
                }
            }
            return output;
        },
        safety: { async release() { model.owned = false; model.releases++; } }
    } };
}

test("JTAG PIO clock is bounded and encoded separately from legacy timing", async () => {
    const { model, probe } = fixture();
    const jtag = new JtagTransport(probe);
    await assert.rejects(jtag.open({ clockHz: 999 }), RangeError);
    await assert.rejects(jtag.open({ clockHz: 5000001 }), RangeError);
    await assert.rejects(jtag.open({ clockHz: 1000, halfPeriodUs: 1 }), RangeError);
    await jtag.open({ clockHz: 1000000 });
    assert.equal(model.options.length, 12);
    assert.equal(model.options.readUInt32LE(4), 0);
    assert.equal(model.options.readUInt32LE(8), 1000000);
    await jtag.close();
});

test("TAP paths capture one bit on the exit edge in both shift registers", async () => {
    const { model, probe } = fixture();
    const jtag = new JtagTransport(probe);
    await jtag.open();
    for (const register of ["IR", "DR"]) {
        model.clocks.length = 0;
        assert.deepEqual(await jtag.scan(register, Buffer.of(1), 1), Buffer.of(1));
        assert.deepEqual(model.clocks.filter(edge => edge.capture), [{ tms: 1, tdi: 1, capture: true }]);
        assert.equal(model.clocks.map(edge => edge.tms).join(""), register === "IR" ? "1100110" : "100110");
        assert.equal(jtag.state, "idle");
    }
    await jtag.close();
});

test("two TAPs: nearest TDO BYPASS shifts ahead of a non-byte-aligned register", async () => {
    const { model, probe } = fixture();
    const jtag = new JtagTransport(probe);
    await jtag.open();
    await jtag.scan("IR", Buffer.of(0x2f, 0), 9);
    const device = Array.from({ length: 68 }, (_, index) => Number(index % 3 === 0));
    model.capture = [0, ...device];
    model.clocks.length = 0;
    const capture = await jtag.scan("DR", Buffer.alloc(9, 0xff), 69);
    const bits = Array.from({ length: 69 }, (_, index) => (capture[index >> 3] >> (index & 7)) & 1);
    assert.deepEqual(bits, [0, ...device]);
    assert.equal(capture[8] >> 5, 0);
    assert.equal(model.clocks.filter(edge => edge.capture && edge.tms).length, 1);
    assert.equal(model.capture.length, 0);
    await jtag.close();
});

test("conflicting acquisition never releases another owner; cancellation releases its own lease", async () => {
    const { model, probe } = fixture();
    const jtag = new JtagTransport(probe);
    const competitor = new JtagTransport(probe);
    await jtag.open();
    await assert.rejects(competitor.open(), /already owned/);
    await competitor.close();
    assert.equal(model.releases, 0);
    const abort = new AbortController();
    abort.abort();
    await assert.rejects(jtag.scan("DR", Buffer.of(0), 1, { signal: abort.signal }), { name: "AbortError" });
    assert.equal(model.releases, 1);
    assert.equal(jtag.state, null);
});