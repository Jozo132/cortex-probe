#!/usr/bin/env node

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { CortexProbe } from "../src/index.js";
import { SwdMemory } from "../src/swd.js";

const { values: { serial } } = parseArgs({ options: { serial: { type: "string" } } });
assert.match(serial ?? "", /^[0-9a-f]{16}$/i);
const observer = await readFile(new URL("../../targets/stm32f103c8/pinout-observer/.wicro/build/firmware.bin", import.meta.url));
assert.equal(createHash("sha256").update(observer).digest("hex"), "9f6693551c9402a870e25bb608e7eb7c26ee9b3343057d23c924d1ed8dd75375");

const probe = await CortexProbe.connect({ serial });
const memory = new SwdMemory(probe);
let fixture = false;
const start = (mask, duration) => {
    const payload = Buffer.alloc(10, 0xff);
    payload.writeUInt16LE(mask);
    payload.writeUInt32LE(duration, 2);
    return probe.request(0x0630, payload);
};
async function status() {
    const packet = await probe.request(0x0631);
    assert.equal(packet.length, 21);
    return { faults: packet.readUInt32LE(), trace: packet.readUInt32LE(4), running: packet[20] !== 0 };
}
async function assertPassive() {
    for (let pin = 0; pin < 16; pin++) assert.equal((await probe.gpio.status(pin)).outputEnabled, false, `GP${pin} still drives`);
}
try {
    const identity = await probe.system.info();
    await memory.open({ halfPeriodUs: 2 });
    assert.equal(await memory.read32(0xe0042000), 0x20036410);
    assert.equal((await memory.readMemory(0x1ffff7e8, 12)).toString("hex"), "1f0037000831343039303142");
    assert.ok((await memory.readMemory(0x08000000, observer.length)).equals(observer));
    assert.ok((await memory.read32(0x40022010)) & 0x80);
    assert.equal(await memory.read32(0x40010818), 0);
    assert.equal(await memory.read32(0x40010c18), 0);
    const queue = await memory.readMemory(0x20000100, 216);
    assert.equal(queue.readUInt32LE(), 0x43505254);
    for (let slot = 24; slot < queue.length; slot += 48) assert.equal(queue.readUInt32LE(slot), queue.readUInt32LE(slot + 24));
    await probe.gpio.receive(0xffff);
    await assert.rejects(start(0x0103, 100000), { status: 1 });
    await assert.rejects(start(3, 100000), { status: 4 });
    await assertPassive();

    fixture = true;
    await memory.write32(0x40010810, 0x7300000);
    await memory.write32(0x40010c10, 0x3010000);
    await memory.write32(0x40010800, 0x44224444);
    const modeAHigh = await memory.read32(0x40010804);
    await memory.write32(0x40010804, ((modeAHigh & 0xfffff000) | 0x222) >>> 0);
    const modeBLow = await memory.read32(0x40010c00);
    await memory.write32(0x40010c00, ((modeBLow & 0xfffffff0) | 2) >>> 0);
    const modeBHigh = await memory.read32(0x40010c04);
    await memory.write32(0x40010c04, ((modeBHigh & 0xffffff00) | 0x22) >>> 0);
    for (const item of [0x10003, 3, 0x10003]) await memory.write32(0x40010818, item);
    await memory.read32(0x40010818);
    assert.equal(await memory.read32(0x40010818), 0x10003);
    await assert.rejects(start(0x00c0, 100000), { status: 4 });

    await start(3, 2000000);
    assert.equal((await status()).running, true);
    await assert.rejects(probe.request(0x0401), { status: 5 });
    await probe.request(0x0633);
    const stopped = await status();
    assert.equal(stopped.running, false);
    assert.equal(stopped.faults, 0);
    await assertPassive();

    await start(3, 2000000);
    assert.equal((await status()).running, true);
    await delay(320);
    const silent = await status();
    assert.equal(silent.running, false);
    assert.equal(silent.faults, 16);
    await assertPassive();
    console.log(JSON.stringify({ build: identity.buildId, refusal: true, stopped, silent }, null, 2));
} catch (error) {
    console.error("CNC preflight failed:", error);
    throw error;
} finally {
    try {
        await probe.request(0x0633).catch(() => {});
        if (fixture) {
            await assertPassive();
            await memory.close();
            await memory.open({ halfPeriodUs: 2 });
            await memory.write32(0xe000ed0c, 0x05fa0004);
            await delay(50);
            assert.equal(await memory.read32(0x20000100), 0x43505254);
            assert.equal(await memory.read32(0x40010818), 0);
            assert.ok((await memory.read32(0x40022010)) & 0x80);
        }
    } finally {
        try { await memory.close(); } finally { await probe.close(); }
    }
}