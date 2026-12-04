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

const { values } = parseArgs({ options: {
    serial: { type: "string" }, image: { type: "string" }, output: { type: "string" }, "confirm-execution": { type: "boolean" }
} });
assert.match(values.serial ?? "", /^[0-9a-f]{16}$/i, "Select an explicit probe --serial");
assert.ok(values.image && values.output && values["confirm-execution"], "Supply --image, --output and --confirm-execution");
const image = await readFile(values.image);
const hash = (/** @type {Uint8Array} */ data) => createHash("sha256").update(data).digest("hex");
const source = await readFile(new URL("../../targets/stm32f103c8/experiments/cpu-basic.S", import.meta.url));
const observer = await readFile(new URL("../../targets/stm32f103c8/pinout-observer/.wicro/build/firmware.bin", import.meta.url));
assert.equal(hash(image), "b909df9211c92a3385ebef75eb47861025781e8db0a564b85e8234afd7485f37", "Unapproved CPU probe image");
assert.equal(hash(source), "b6063715d8128e3e5e35b3635ba6b6636b1a15a48d957a0bb6728cb5b05ead8b", "CPU probe source changed");
assert.equal(hash(observer), "27efa14333d33af227636d0f268a8b624d9a34fa9ebf65c614a1a50a7abcbc4c", "Unapproved observer image or SRAM layout");
const output = resolve(values.output);
await mkdir(dirname(output), { recursive: true });
const outputFile = await open(output, "wx");
const probe = await CortexProbe.connect({ serial: values.serial });
const memory = new SwdMemory(probe);
const report = { schemaVersion: 1, source: "physical", target: { id: "st.stm32f103-medium-density", revision: "0x2003", uid: "0037001f3034310842313039", authenticity: "unverified" },
    firmwareSha256: hash(image), scenarioId: "cortex-m3-sram-cpu-basic-v1", stimulus: "Execute the same bounded SRAM instruction probe twice with observer context preserved",
    environment: { recordedAt: new Date().toISOString(), probeSerial: values.serial, probe: await probe.system.info(), observerSha256: hash(observer),
        sourceSha256: hash(source), imageBase64: image.toString("base64"), loadAddress: 0x20000100, resultAddress: 0x20000200, halfPeriodUs: 2,
        build: "arm-none-eabi-gcc -mcpu=cortex-m3 -mthumb -nostdlib -Wl,-Ttext=0x20000100 -Wl,-e,probe_start; arm-none-eabi-objcopy -O binary",
        limitations: "No external pins driven; no timing or electrical measurements. Original core context and scratch SRAM are restored on success." },
    observations: /** @type {any[]} */ ([]), captures: /** @type {any[]} */ ([]), reconciledWrites: 0, cleanup: "not-started", error: /** @type {string|null} */ (null), swd: /** @type {any} */ ({}) };
let halted = false, haltRequested = false, modified = false, savedRegisters = /** @type {number[]|null} */ (null), savedSpecial = /** @type {number[]|null} */ (null), savedRam = /** @type {Buffer|null} */ (null);
const DHCSR = 0xe000edf0, DCRSR = 0xe000edf4, DCRDR = 0xe000edf8;

async function waitHalt() {
    const deadline = performance.now() + 2000;
    while (performance.now() < deadline) {
        if ((await memory.read32(DHCSR)) & 0x20000) { halted = true; return; }
        await delay(2);
    }
    throw new Error("Cortex-M3 halt timeout");
}
async function waitRegister() {
    const deadline = performance.now() + 1000;
    while (performance.now() < deadline) if ((await memory.read32(DHCSR)) & 0x10000) return;
    throw new Error("Core register transfer timeout");
}
/** @param {number} index */
async function readRegister(index) {
    await memory.write32(DCRSR, index);
    await waitRegister();
    return memory.read32(DCRDR);
}
/** @param {number} index @param {number} value */
async function writeRegister(index, value) {
    await memory.write32(DCRDR, value);
    await memory.write32(DCRSR, index | 0x10000);
    await waitRegister();
    const actual = await readRegister(index);
    if (index === 15 ? (actual & ~1) !== (value & ~1) : actual !== value) throw new Error(`Core register ${index} restore verification failed`);
}
/** @param {number} address @param {number} value */
async function writeRam(address, value) {
    try { await memory.write32(address, value); }
    catch (error) {
        if (await memory.read32(address) !== value) throw error;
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
try {
    await memory.open({ halfPeriodUs: 2 });
    const mailbox = await memory.readMemory(0x20000000, 8);
    assert.equal(mailbox.readUInt32LE(0), 0x4350504f);
    assert.equal(mailbox.readUInt32LE(4), 1);
    assert.equal(await memory.read32(0xe0042000), 0x20036410, "Unexpected target revision");
    assert.equal((await memory.readMemory(0x1ffff7e8, 12)).toString("hex"), "1f0037000831343039303142", "Unexpected target UID");
    assert.ok((await memory.readMemory(0x08000000, observer.length)).equals(observer), "Target observer image differs from approved image");
    assert.equal((await memory.read32(DHCSR)) & 0x20000, 0, "Observer must be running before capture");
    await checkObserver();
    haltRequested = true;
    await memory.write32(DHCSR, 0xa05f0003);
    await waitHalt();
    savedRegisters = [];
    for (let index = 0; index <= 16; index++) savedRegisters.push(await readRegister(index));
    savedSpecial = [];
    for (const index of [17, 18, 20]) savedSpecial.push(await readRegister(index));
    savedRam = await memory.readMemory(0x20000100, 0x180);
    modified = true;
    const padded = Buffer.alloc(Math.ceil(image.length / 4) * 4); image.copy(padded);
    for (let offset = 0; offset < padded.length; offset += 4) await writeRam(0x20000100 + offset, padded.readUInt32LE(offset));
    assert.ok((await memory.readMemory(0x20000100, padded.length)).equals(padded), "SRAM image readback mismatch");
    for (let run = 0; run < 2; run++) {
        await writeRam(0x20000200, 0);
        await writeRegister(15, 0x20000101);
        await memory.write32(DHCSR, 0xa05f0001); halted = false;
        await waitHalt();
        const result = await memory.readMemory(0x20000200, 60);
        assert.equal(result.readUInt32LE(0), 0x43505531, "CPU probe did not complete");
        report.captures.push({ run, rawHex: result.toString("hex"), words: Array.from({ length: 15 }, (_, index) => result.readUInt32LE(index * 4)) });
    }
    const names = ["magic", "add_carry_result", "add_carry_apsr", "add_overflow_result", "add_overflow_apsr", "lsr_result", "lsr_apsr", "clz", "rbit", "ldrb", "ldrh", "ldrsb", "ldrsh", "primask", "basepri"];
    for (let index = 0; index < names.length; index++) report.observations.push({ id: names[index], value: report.captures[0].words[index], uncertainty: 0, unit: "bits",
        readings: report.captures.map(capture => capture.words[index]), stable: report.captures.every(capture => capture.words[index] === report.captures[0].words[index]) });
} catch (error) {
    report.error = error instanceof Error ? error.message : String(error);
    process.exitCode = 1;
} finally {
    try {
        if (haltRequested && !modified && !halted) halted = Boolean((await memory.read32(DHCSR)) & 0x20000);
        if (savedRegisters && savedSpecial && savedRam && modified) {
            if (!halted) { await memory.write32(DHCSR, 0xa05f0003); await waitHalt(); }
            for (let offset = 0; offset < savedRam.length; offset += 4) await writeRam(0x20000100 + offset, savedRam.readUInt32LE(offset));
            assert.ok((await memory.readMemory(0x20000100, savedRam.length)).equals(savedRam), "Scratch SRAM restore mismatch");
            for (let index = 0; index <= 16; index++) await writeRegister(index, savedRegisters[index]);
            for (const [offset, index] of [17, 18, 20].entries()) assert.equal(await readRegister(index), savedSpecial[offset], `Core register ${index} changed`);
            await memory.write32(DHCSR, 0xa05f0001); halted = false;
            await checkObserver();
            report.cleanup = "scratch-and-core-restored-observer-acknowledged";
        } else if (halted) {
            await memory.write32(DHCSR, 0xa05f0001); halted = false;
            report.cleanup = "resumed-before-modification";
        }
    } catch (error) {
        if (modified && !halted) {
            try { await memory.write32(DHCSR, 0xa05f0003); await waitHalt(); } catch {}
        }
        report.cleanup = `FAILED: ${error instanceof Error ? error.message : String(error)}; target may be halted or modified`;
        process.exitCode = 1;
    }
    try { report.swd = { counters: await memory.stats(), recoveries: memory.recoveries, readRetries: memory.readRetries }; } catch {}
    await memory.close().catch(() => {});
    await probe.close();
    await outputFile.writeFile(`${JSON.stringify(report, null, 2)}\n`);
    await outputFile.close();
    console.log(JSON.stringify({ output, captures: report.captures.length, cleanup: report.cleanup, error: report.error, swd: report.swd }, null, 2));
}