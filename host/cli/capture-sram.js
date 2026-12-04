#!/usr/bin/env node
// @ts-check
"use strict";

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, open, readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { CortexProbe } from "../src/index.js";
import { SwdMemory } from "../src/swd.js";

const { values } = parseArgs({ options: { serial: { type: "string" }, output: { type: "string" }, "confirm-execution": { type: "boolean" } } });
assert.match(values.serial ?? "", /^[0-9a-f]{16}$/i, "Select an explicit probe --serial");
assert.ok(values.output && values["confirm-execution"], "Supply --output and --confirm-execution");
const observer = await readFile(new URL("../../targets/stm32f103c8/pinout-observer/.wicro/build/firmware.bin", import.meta.url));
assert.equal(createHash("sha256").update(observer).digest("hex"), "27efa14333d33af227636d0f268a8b624d9a34fa9ebf65c614a1a50a7abcbc4c", "Unapproved observer SRAM layout");
const output = resolve(values.output);
await mkdir(dirname(output), { recursive: true });
const file = await open(output, "wx");
const probe = await CortexProbe.connect({ serial: values.serial });
const memory = new SwdMemory(probe);
const address = 0x20000100, length = 64;
const report = { schemaVersion: 1, source: "physical", scenarioId: "observer-sram-patterns-v1", recordedAt: new Date().toISOString(),
    target: { id: "st.stm32f103-medium-density", revision: "0x2003", uid: "0037001f3034310842313039", authenticity: "unverified" },
    probe: await probe.system.info(), observerSha256: createHash("sha256").update(observer).digest("hex"), address, length, halfPeriodUs: 2,
    limitations: "Running observer, 64 bytes of linked-unused SRAM only; no power-cycle, retention, timing, GPIO or electrical claims.",
    captures: /** @type {any[]} */ ([]), reconciledWrites: 0, cleanup: "not-started", error: /** @type {string|null} */ (null), swd: /** @type {any} */ ({}) };
let saved = /** @type {Buffer|null} */ (null), modified = false;
/** @param {number} target @param {number} value */
async function writeWord(target, value) {
    try { await memory.write32(target, value >>> 0); }
    catch (error) {
        if (await memory.read32(target) !== (value >>> 0)) throw error;
        report.reconciledWrites++;
    }
}
async function checkObserver() {
    const request = ((await memory.read32(0x2000000c)) + 1) >>> 0;
    await memory.write32(0x20000008, request);
    const deadline = performance.now() + 1000;
    while (performance.now() < deadline) {
        if (await memory.read32(0x2000000c) === request) return;
        await delay(2);
    }
    throw new Error("Observer mailbox acknowledgement timeout");
}
const patterns = [
    ["zeros", (/** @type {number} */ index) => 0],
    ["ones", (/** @type {number} */ index) => 0xffffffff],
    ["checkerboard", (/** @type {number} */ index) => index % 2 ? 0x55555555 : 0xaaaaaaaa],
    ["inverse-checkerboard", (/** @type {number} */ index) => index % 2 ? 0xaaaaaaaa : 0x55555555],
    ["walking-low-bits", (/** @type {number} */ index) => 2 ** index],
    ["walking-high-bits", (/** @type {number} */ index) => 2 ** (index + 16)],
    ["address", (/** @type {number} */ index) => address + index * 4],
    ["inverted-address", (/** @type {number} */ index) => (~(address + index * 4)) >>> 0]
];
try {
    await memory.open({ halfPeriodUs: 2 });
    assert.equal(await memory.read32(0xe0042000), 0x20036410, "Unexpected target revision");
    assert.equal((await memory.readMemory(0x1ffff7e8, 12)).toString("hex"), "1f0037000831343039303142", "Unexpected target UID");
    assert.ok((await memory.readMemory(0x08000000, observer.length)).equals(observer), "Target observer image differs from approved image");
    const identity = await memory.readMemory(0x20000000, 8);
    assert.equal(identity.readUInt32LE(0), 0x4350504f);
    assert.equal(identity.readUInt32LE(4), 1);
    assert.equal((await memory.read32(0xe000edf0)) & 0x20000, 0, "Observer is halted");
    await checkObserver();
    saved = await memory.readMemory(address, length);
    modified = true;
    for (const [name, pattern] of patterns) {
        const expected = Buffer.alloc(length);
        for (let index = 0; index < length / 4; index++) {
            expected.writeUInt32LE(pattern(index) >>> 0, index * 4);
            await writeWord(address + index * 4, expected.readUInt32LE(index * 4));
        }
        const actual = await memory.readMemory(address, length);
        report.captures.push({ name, expectedHex: expected.toString("hex"), actualHex: actual.toString("hex"), matches: actual.equals(expected) });
        if (!actual.equals(expected)) throw new Error(`SRAM pattern mismatch: ${name}`);
    }
} catch (error) {
    report.error = error instanceof Error ? error.message : String(error);
    process.exitCode = 1;
} finally {
    if (modified && saved) {
        try {
            for (let offset = 0; offset < length; offset += 4) await writeWord(address + offset, saved.readUInt32LE(offset));
            assert.ok((await memory.readMemory(address, length)).equals(saved), "SRAM restore verification failed");
            await checkObserver();
            report.cleanup = "original-sram-restored-observer-acknowledged";
        } catch (error) {
            report.cleanup = `FAILED: ${error instanceof Error ? error.message : String(error)}; scratch SRAM may be modified`;
            process.exitCode = 1;
        }
    }
    try { report.swd = { counters: await memory.stats(), recoveries: memory.recoveries, readRetries: memory.readRetries }; } catch {}
    await memory.close().catch(() => {});
    await probe.close();
    await file.writeFile(`${JSON.stringify(report, null, 2)}\n`);
    await file.close();
    console.log(JSON.stringify({ output, captures: report.captures.length, cleanup: report.cleanup, error: report.error, swd: report.swd }, null, 2));
}