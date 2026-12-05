#!/usr/bin/env node

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { CortexProbe } from "../src/index.js";
import { SwdMemory } from "../src/swd.js";

const { values } = parseArgs({ options: { serial: { type: "string" }, image: { type: "string" }, output: { type: "string" } } });
assert.match(values.serial ?? "", /^[0-9a-f]{16}$/i);
assert.ok(values.image && values.output);
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const image = await readFile(values.image);
assert.equal(sha(image), "5dd5f4a0a6631694017554a34bcd6bf9dc2831da1e85e5cb66d1cf6f0a6ed642");
const observer = await readFile(new URL("../../targets/stm32f103c8/pinout-observer/.wicro/build/firmware.bin", import.meta.url));
assert.equal(sha(observer), "9f6693551c9402a870e25bb608e7eb7c26ee9b3343057d23c924d1ed8dd75375");

const probe = await CortexProbe.connect({ serial: values.serial });
const memory = new SwdMemory(probe);
const mailbox = 0x20003000, ready = 0x434e4301, arm = 0x434e43a5, prepared = 0x434e43b5, stopped = 0x434e43ff;
const dhcsr = 0xe000edf0;
const program = "G1 X0.12 F600\n";
const report = { serial: values.serial, imageSha256: sha(image), program, seed: 42,
    plant: { delayTicks: 1, acceleration: 256, maxSpeed: 256, edgesPerStep: 1 }, runs: [] };
let launched = false;

async function waitFor(predicate, description) {
    const deadline = performance.now() + 1500;
    do { if (await predicate()) return; await delay(2); } while (performance.now() < deadline);
    throw new Error(`Timeout: ${description}`);
}

async function writeRegister(index, value) {
    await memory.write32(0xe000edf8, value);
    await memory.write32(0xe000edf4, 0x10000 | index);
    await waitFor(async () => (await memory.read32(dhcsr)) & 0x10000, "SWD core register transfer");
}

async function verifyObserver() {
    assert.equal(await memory.read32(0xe0042000), 0x20036410);
    assert.equal((await memory.readMemory(0x1ffff7e8, 12)).toString("hex"), "1f0037000831343039303142");
    assert.ok((await memory.readMemory(0x08000000, observer.length)).equals(observer));
    assert.ok((await memory.read32(0x40022010)) & 0x80);
    assert.equal(await memory.read32(0x40010818), 0);
    assert.equal(await memory.read32(0x40010c18), 0);
    const queue = await memory.readMemory(0x20000100, 216);
    assert.equal(queue.readUInt32LE(), 0x43505254);
    for (let slot = 24; slot < queue.length; slot += 48) assert.equal(queue.readUInt32LE(slot), queue.readUInt32LE(slot + 24));
    const request = ((await memory.read32(0x20000008)) + 1) >>> 0;
    await memory.write32(0x20000008, request);
    await waitFor(async () => (await memory.read32(0x2000000c)) === request, "observer acknowledgement");
}

async function restore() {
    await probe.request(0x0633);
    await memory.close();
    for (let pin = 0; pin < 16; pin++) {
        const state = await probe.gpio.status(pin);
        assert.equal(state.outputEnabled, false);
        assert.equal(state.driver, 0);
    }
    await memory.open({ halfPeriodUs: 2 });
    await memory.write32(0xe000ed0c, 0x05fa0004);
    await delay(50);
    await verifyObserver();
    launched = false;
}

async function run(missedStep) {
    const result = { missedStep, events: [] };
    report.runs.push(result);
    await probe.gpio.receive(0xffff);
    launched = true;
    await memory.write32(dhcsr, 0xa05f0003);
    await waitFor(async () => (await memory.read32(dhcsr)) & 0x20000, "target halt");
    await memory.write32Block(0x20000400, image);
    await memory.write32Block(mailbox, Buffer.alloc(256));
    for (const [reg, value] of [[20, 0], [17, image.readUInt32LE(0)], [13, image.readUInt32LE(0)],
        [16, 0x01000000], [15, image.readUInt32LE(4) & ~1]]) await writeRegister(reg, value);
    await memory.write32(dhcsr, 0xa05f0001);
    await waitFor(async () => (await memory.read32(mailbox + 4)) === ready, "SRAM controller ready");
    const request = Buffer.alloc(196);
    request.writeUInt32LE(2000);
    request.write(program, 4, "ascii");
    await memory.write32Block(mailbox + 36, request);
    await memory.write32(mailbox, arm);
    await waitFor(async () => (await memory.read32(mailbox + 4)) === prepared, "receiver lock and target preparation");
    const payload = Buffer.alloc(10);
    payload.writeUInt16LE(3);
    payload.writeUInt32LE(500000, 2);
    payload.writeUInt32LE(missedStep ?? 0xffffffff, 6);
    const limits = await probe.capture.limits();
    const count = Math.min(16384, limits.capacityWords * 2);
    await probe.capture.start({ hz: 1000000, count, width: 16, mask: 0x8133, mode: 1, pin: 15 });
    await memory.write32(mailbox, arm);
    await probe.request(0x0630, payload);
    await waitFor(async () => {
        const status = await probe.request(0x0631);
        result.probe = { faults: status.readUInt32LE(), steps: status.readUInt32LE(8), running: !!status[20] };
        if (result.probe.running) await delay(15);
        return !result.probe.running;
    }, "local plant run");
    for (;;) {
        const trace = await probe.request(0x0632);
        if (!trace.length) break;
        for (let offset = 0; offset < trace.length; offset += 8)
            result.events.push({ us: trace.readUInt32LE(offset), levels: trace.readUInt16LE(offset + 4),
                changed: trace.readUInt16LE(offset + 6) });
    }
    await delay(25);
    const { armedUs, ...capture } = await probe.capture.status();
    result.pio = { ...capture, runs: [] };
    if (capture.state === "done") {
        for (let offset = 0; offset < capture.count;) {
            const block = await probe.capture.readRle(offset);
            result.pio.runs.push(...block.runs);
            offset = block.nextOffset;
        }
        let samples = 0;
        for (const item of result.pio.runs) {
            if (item.value & 0x100) {
                result.pio.firstStepUs ??= 1000000 * samples / capture.sampleHz;
                break;
            }
            samples += item.length;
        }
    }
    await memory.close();
    await memory.open({ halfPeriodUs: 2 });
    const target = await memory.readMemory(mailbox + 4, 24);
    result.target = { state: target.readUInt32LE(), faults: target.readUInt32LE(4), ticks: target.readUInt32LE(8),
        measured: target.readInt32LE(12) };
    await restore();
    assert.equal(result.probe.faults, 0, "RP2350 capture/plant fault; see raw trace");
    assert.equal(result.target.state, stopped, "STM32 did not stop at the configured run bound");
    assert.equal(result.target.faults, 0, "STM32 timing or queue fault");
    assert.equal(result.target.measured, 12);
    assert.equal(result.probe.steps, missedStep ? 13 : 12);
}

try {
    report.probe = await probe.system.info();
    await memory.open({ halfPeriodUs: 2 });
    await verifyObserver();
    await run(null);
    await run(1);
} catch (error) {
    report.error = String(error);
    throw error;
} finally {
    try {
        if (launched) await restore();
    } catch (error) {
        report.recoveryError = String(error);
        throw error;
    } finally {
        try { await memory.close(); } finally {
            await probe.close();
            await writeFile(values.output, `${JSON.stringify(report, null, 2)}\n`, { flag: "wx" });
        }
    }
}