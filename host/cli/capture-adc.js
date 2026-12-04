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
const observerSha256 = createHash("sha256").update(observer).digest("hex");
assert.equal(observerSha256, "27efa14333d33af227636d0f268a8b624d9a34fa9ebf65c614a1a50a7abcbc4c", "Unapproved observer");
const output = resolve(values.output);
await mkdir(dirname(output), { recursive: true });
const file = await open(output, "wx");
const probe = await CortexProbe.connect({ serial: values.serial });
const memory = new SwdMemory(probe);
const RESET = 0x4002100c, ENABLE = 0x40021018, ADC = 0x40012400, ADC_BIT = 0x200;
const report = { schemaVersion: 1, source: "physical", scenarioId: "observer-adc1-vrefint-v1", recordedAt: new Date().toISOString(),
    target: { id: "st.stm32f103-medium-density", revision: "0x2003", uid: "0037001f3034310842313039", authenticity: "unverified" },
    probe: await probe.system.info(), observerSha256, halfPeriodUs: 2,
    configuration: { channel: 17, sampleCycles: 239.5, trigger: "regular software", count: 10, adcClock: "nominal HSI / 2", injection: false, interrupts: false, dma: false },
    limitations: "Raw ADC codes only; no calibrated voltage, temperature, external analog input or timing claim. ADC1 is reset before and after; prior dormant ADC1 state is not restored.",
    registers: /** @type {Record<string, number>} */ ({}), samples: /** @type {{status: number, data: number, statusAfterRead: number}[]} */ ([]),
    cleanup: "not-started", error: /** @type {string|null} */ (null), swd: /** @type {any} */ ({}) };
let touched = false, originalReset = 0, originalEnable = 0;
/** @param {number} address @param {number} value */
async function writeVerified(address, value) {
    try { await memory.write32(address, value >>> 0); }
    catch (error) { if (await memory.read32(address) !== (value >>> 0)) throw error; }
    assert.equal(await memory.read32(address), value >>> 0, `Register readback mismatch at 0x${address.toString(16)}`);
}
/** @param {number} address @param {number} mask @param {boolean} set */
async function waitBit(address, mask, set) {
    const deadline = performance.now() + 1000;
    while (performance.now() < deadline) {
        const value = await memory.read32(address);
        if (Boolean(value & mask) === set) return value;
        await delay(2);
    }
    throw new Error(`Register bit timeout at 0x${address.toString(16)}`);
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
    assert.equal(await memory.read32(0xe0042000), 0x20036410, "Unexpected target revision");
    assert.equal((await memory.readMemory(0x1ffff7e8, 12)).toString("hex"), "1f0037000831343039303142", "Unexpected target UID");
    assert.ok((await memory.readMemory(0x08000000, observer.length)).equals(observer), "Unexpected observer image");
    assert.equal(await memory.read32(0x20000000), 0x4350504f);
    assert.equal(await memory.read32(0x20000004), 1);
    report.registers.rccCfgr = await memory.read32(0x40021004);
    assert.equal(report.registers.rccCfgr, 0, "Unexpected ADC clock configuration");
    await checkObserver();
    originalReset = await memory.read32(RESET);
    originalEnable = await memory.read32(ENABLE);
    assert.equal(originalReset & ADC_BIT, 0, "ADC1 reset is already asserted");
    assert.equal(originalEnable & ADC_BIT, 0, "ADC1 is already clocked and may be in use");
    touched = true;
    await writeVerified(RESET, originalReset | ADC_BIT);
    await writeVerified(ENABLE, originalEnable | ADC_BIT);
    await writeVerified(RESET, originalReset);
    report.registers.initialCr1 = await memory.read32(ADC + 4);
    report.registers.initialCr2 = await memory.read32(ADC + 8);
    assert.equal(report.registers.initialCr1, 0);
    assert.equal(report.registers.initialCr2, 0);
    await writeVerified(ADC + 0x0c, 7 << 21);
    await writeVerified(ADC + 0x34, 17);
    await writeVerified(ADC + 8, 0x008e0000);
    await writeVerified(ADC + 8, 0x008e0001);
    await delay(10);
    await memory.write32(ADC + 8, 0x008e0009);
    report.registers.resetCalibration = await waitBit(ADC + 8, 8, false);
    await memory.write32(ADC + 8, 0x008e0005);
    report.registers.calibrated = await waitBit(ADC + 8, 4, false);
    report.registers.beforeFirstTrigger = await memory.read32(ADC);
    assert.equal(report.registers.beforeFirstTrigger & 2, 0, "ADC EOC is already set before the first trigger");
    for (let index = 0; index < 10; index++) {
        await memory.write32(ADC + 8, 0x00de0001);
        const status = await waitBit(ADC, 2, true);
        const data = await memory.read32(ADC + 0x4c);
        const statusAfterRead = await memory.read32(ADC);
        report.samples.push({ status, data, statusAfterRead });
        assert.ok(data <= 0xfff, "ADC result exceeds 12 bits");
        assert.equal(statusAfterRead & 2, 0, "ADC EOC did not clear on data read");
    }
} catch (error) {
    report.error = error instanceof Error ? error.message : String(error);
    process.exitCode = 1;
} finally {
    if (touched) {
        try {
            await writeVerified(RESET, originalReset | ADC_BIT);
            await writeVerified(ENABLE, originalEnable);
            await writeVerified(RESET, originalReset);
            await checkObserver();
            report.cleanup = "adc1-reset-gates-restored-observer-acknowledged";
        } catch (error) {
            report.cleanup = `FAILED: ${error instanceof Error ? error.message : String(error)}; ADC1 or RCC state may be changed`;
            process.exitCode = 1;
        }
    }
    try { report.swd = { counters: await memory.stats(), recoveries: memory.recoveries, readRetries: memory.readRetries }; } catch {}
    await memory.close().catch(() => {});
    await probe.close();
    await file.writeFile(`${JSON.stringify(report, null, 2)}\n`);
    await file.close();
    console.log(JSON.stringify({ output, registers: report.registers, samples: report.samples, cleanup: report.cleanup, error: report.error, swd: report.swd }, null, 2));
}