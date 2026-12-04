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
const RESET = 0x40021010, ENABLE = 0x4002101c, TIM = 0x40000000;
const report = { schemaVersion: 1, source: "physical", scenarioId: "observer-tim2-internal-update-v1", recordedAt: new Date().toISOString(),
    target: { id: "st.stm32f103-medium-density", revision: "0x2003", uid: "0037001f3034310842313039", authenticity: "unverified" },
    probe: await probe.system.info(), observerSha256, halfPeriodUs: 2,
    limitations: "TIM2 is reset before and after the test; prior dormant TIM2 state is not restored. Channels and interrupts remain disabled. No pin, clock accuracy or calibrated timing claim.",
    registers: /** @type {Record<string, number>} */ ({}), cleanup: "not-started", error: /** @type {string|null} */ (null), swd: /** @type {any} */ ({}) };
let touched = false, originalReset = 0, originalEnable = 0;
/** @param {number} address @param {number} value */
async function writeVerified(address, value) {
    try { await memory.write32(address, value >>> 0); }
    catch (error) { if (await memory.read32(address) !== (value >>> 0)) throw error; }
    assert.equal(await memory.read32(address), value >>> 0, `Register readback mismatch at 0x${address.toString(16)}`);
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
    assert.equal(await memory.read32(0x40010800), 0x44444444, "TIM2 PA0-PA3 are not inputs");
    assert.equal((await memory.read32(0x40010804)) >>> 28, 8, "TIM2 PA15 is not an input");
    const gpioB = await memory.read32(0x40010c00);
    assert.equal((gpioB >>> 12) & 3, 0, "TIM2 PB3 is not an input");
    assert.equal((await memory.read32(0x40010c04)) & 0x0000ff00, 0x00004400, "TIM2 PB10-PB11 are not inputs");
    await checkObserver();
    originalReset = await memory.read32(RESET);
    originalEnable = await memory.read32(ENABLE);
    assert.equal(originalReset & 1, 0, "TIM2 reset is already asserted");
    assert.equal(originalEnable & 1, 0, "TIM2 is already clocked and may be in use");
    touched = true;
    await writeVerified(RESET, originalReset | 1);
    await writeVerified(ENABLE, originalEnable | 1);
    await writeVerified(RESET, originalReset);
    report.registers.initialCr1 = await memory.read32(TIM);
    report.registers.initialDier = await memory.read32(TIM + 0x0c);
    report.registers.initialCcer = await memory.read32(TIM + 0x20);
    assert.equal(report.registers.initialCr1, 0);
    assert.equal(report.registers.initialDier, 0);
    assert.equal(report.registers.initialCcer, 0);
    await writeVerified(TIM + 0x28, 7);
    await writeVerified(TIM + 0x2c, 0xffff);
    await memory.write32(TIM + 0x14, 1);
    await writeVerified(TIM + 0x10, 0);
    await writeVerified(TIM + 0x24, 0);
    await writeVerified(TIM, 1);
    await delay(90);
    report.registers.runningCnt1 = await memory.read32(TIM + 0x24);
    report.registers.runningCnt2 = await memory.read32(TIM + 0x24);
    report.registers.runningSr = await memory.read32(TIM + 0x10);
    assert.equal(report.registers.runningSr & 1, 1, "No TIM2 update flag observed");
    await writeVerified(TIM, 0);
    report.registers.stoppedCnt1 = await memory.read32(TIM + 0x24);
    report.registers.stoppedCnt2 = await memory.read32(TIM + 0x24);
    assert.equal(report.registers.stoppedCnt1, report.registers.stoppedCnt2, "Stopped TIM2 counter changed");
    await writeVerified(TIM + 0x10, 0);
    report.registers.clearedSr = await memory.read32(TIM + 0x10);
} catch (error) {
    report.error = error instanceof Error ? error.message : String(error);
    process.exitCode = 1;
} finally {
    if (touched) {
        try {
            await writeVerified(RESET, originalReset | 1);
            await writeVerified(ENABLE, originalEnable);
            await writeVerified(RESET, originalReset);
            await checkObserver();
            report.cleanup = "tim2-reset-gates-restored-observer-acknowledged";
        } catch (error) {
            report.cleanup = `FAILED: ${error instanceof Error ? error.message : String(error)}; timer or RCC state may be changed`;
            process.exitCode = 1;
        }
    }
    try { report.swd = { counters: await memory.stats(), recoveries: memory.recoveries, readRetries: memory.readRetries }; } catch {}
    await memory.close().catch(() => {});
    await probe.close();
    await file.writeFile(`${JSON.stringify(report, null, 2)}\n`);
    await file.close();
    console.log(JSON.stringify({ output, registers: report.registers, cleanup: report.cleanup, error: report.error, swd: report.swd }, null, 2));
}