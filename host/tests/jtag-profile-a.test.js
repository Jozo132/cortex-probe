import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { scanProfileA } from "../cli/jtag-profile-a.js";

const profile = JSON.parse(await readFile(new URL("../targets/blue-pill-rp2350a.json", import.meta.url), "utf8"));
const image = Buffer.from("78a56e2b", "hex");

function offlineTransport({ badImage = false, failScan = false, activePin = false, wrongId = false } = {}) {
    const events = [];
    const discovery = Buffer.from("7704a03b41004116ffffffff", "hex");
    if (wrongId) discovery[4] ^= 2;
    const uid = Buffer.from("1f0037000831343039303142", "hex");
    const words = new Map([
        [0x08000000, badImage ? 0 : image.readUInt32LE()],
        [0xe0042000, 0x20036410], [0x40022010, 0x80],
        [0x20000000, 0x4350504f], [0x20000004, 1], [0x20000008, 12], [0x2000000c, 12],
        ...[0, 4, 8].map(offset => [0x1ffff7e8 + offset, uid.readUInt32LE(offset)])
    ]);
    let owner = null, capturedBits = 0, selected = 0, address = 0, posted = 0;
    const probe = {
        system: { async info() { return { profile: profile.id }; }, async capabilities() { return { swd: true, jtag: true }; } },
        gpio: { async status(pin) { return { pin, outputEnabled: activePin && pin === 0, driver: 0 }; } },
        safety: { async release() {
            assert.notEqual(owner, null, "released without owning debug pins");
            events.push(`release ${owner}`);
            owner = null;
        } },
        async request(command, payload) {
            if (command === 0x0400 || command === 0x0410) {
                assert.equal(owner, null, "debug leases overlapped");
                owner = command === 0x0400 ? "SWD" : "JTAG";
                events.push(`open ${owner}`);
                return Buffer.alloc(0);
            }
            if (command === 0x0411) {
                assert.equal(owner, "JTAG");
                if (!(payload[1] & 128)) return Buffer.alloc(0);
                if (failScan) throw new Error("simulated capture failure");
                const count = (payload[1] & 63) || 64;
                const response = Buffer.alloc(Math.ceil(count / 8));
                for (let bit = 0; bit < count; bit++, capturedBits++) {
                    response[bit >> 3] |= ((discovery[(capturedBits >> 3) % 12] >>> (capturedBits & 7)) & 1) << (bit & 7);
                }
                return response;
            }
            assert.equal(owner, "SWD");
            const response = Buffer.alloc(5);
            if (command === 0x0401) {
                events.push("select SWD");
                return response;
            }
            assert.equal(command, 0x0402);
            const [ap, read, register] = payload;
            const value = payload.readUInt32LE(3);
            if (!ap && read) response.writeUInt32LE({ 0: 0x1ba01477, 4: 0xa0000000, 12: posted }[register], 1);
            if (!ap && !read && register === 8) selected = value;
            if (ap && read) {
                response.writeUInt32LE(posted, 1);
                if (selected === 0xf0) posted = 0x14770011;
                else {
                    assert.ok(words.has(address), `unexpected read at ${address.toString(16)}`);
                    posted = words.get(address);
                    address += 4;
                }
            }
            if (ap && !read && register === 4) address = value;
            if (ap && !read && register === 12) {
                assert.equal(address, 0x20000008, "only the observer mailbox may be written");
                assert.equal(value, words.get(address) + 1);
                words.set(address, value);
                words.set(address + 4, value);
            }
            return response;
        }
    };
    return { probe, events };
}

const restoredOrder = ["open SWD", "select SWD", "release SWD", "open JTAG", "release JTAG",
    "open SWD", "select SWD", "release SWD"];

test("passive discovery verifies the observer and reacquires ordinary SWD", async () => {
    const { probe, events } = offlineTransport();
    const report = await scanProfileA({ probe, profile, image });
    assert.deepEqual(report.errors, []);
    assert.deepEqual(report.taps.map(taps => taps.map(tap => tap.observed)),
        [[0x3ba00477, 0x16410041], [0x3ba00477, 0x16410041]]);
    assert.equal(report.preflight.ack, 13);
    assert.equal(report.restored.ack, 14);
    assert.deepEqual(report.passiveAfter, []);
    assert.deepEqual(events, restoredOrder);
});

test("preflight refuses nonpassive pins and an incorrect observer image", async () => {
    for (const [options, error, expected] of [
        [{ activePin: true }, /must be passive/, []],
        [{ badImage: true }, /Observer image differs/, restoredOrder.slice(0, 3)]
    ]) {
        const { probe, events } = offlineTransport(options);
        const report = await scanProfileA({ probe, profile, image });
        assert.match(report.errors[0], error);
        assert.equal(report.taps, undefined);
        assert.deepEqual(events, expected);
    }
});

test("a failed capture releases JTAG and still restores SWD", async () => {
    const { probe, events } = offlineTransport({ failScan: true });
    const report = await scanProfileA({ probe, profile, image });
    assert.deepEqual(report.errors, ["Error: simulated capture failure"]);
    assert.equal(report.restored.ack, 14);
    assert.deepEqual(report.passiveAfter, []);
    assert.deepEqual(events, restoredOrder);
});

test("both raw captures are saved even when their IDs fail validation", async () => {
    const { probe, events } = offlineTransport({ wrongId: true });
    const saved = [];
    const report = await scanProfileA({ probe, profile, image, saveRaw: async raw => saved.push(raw.toString("hex")) });
    assert.deepEqual(saved, ["7704a03b43004116ffffffff", "7704a03b43004116ffffffff"]);
    assert.deepEqual(report.rawDiscoveryHex, saved);
    assert.match(report.errors[0], /Unexpected JTAG ID/);
    assert.equal(report.restored.ack, 14);
    assert.deepEqual(events, restoredOrder);
});