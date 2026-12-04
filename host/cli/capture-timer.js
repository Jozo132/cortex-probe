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

const { values } = parseArgs({ options: { serial: { type: "string" }, output: { type: "string" }, timer: { type: "string" }, "confirm-execution": { type: "boolean" } } });
assert.match(values.serial ?? "", /^[0-9a-f]{16}$/i, "Select an explicit probe --serial");
assert.ok(values.output && values["confirm-execution"], "Supply --output and --confirm-execution");
const timers = {
    tim1: { base: 0x40012c00, reset: 0x4002100c, enable: 0x40021018, bit: 1 << 11 },
    tim2: { base: 0x40000000, reset: 0x40021010, enable: 0x4002101c, bit: 1 << 0 },
    tim3: { base: 0x40000400, reset: 0x40021010, enable: 0x4002101c, bit: 1 << 1 },
    tim4: { base: 0x40000800, reset: 0x40021010, enable: 0x4002101c, bit: 1 << 2 }
};
const timerName = values.timer ?? "tim2";
assert.ok(Object.hasOwn(timers, timerName), "Select --timer tim1, tim2, tim3 or tim4");
const timer = timers[/** @type {keyof typeof timers} */ (timerName)];
const observer = await readFile(new URL("../../targets/stm32f103c8/pinout-observer/.wicro/build/firmware.bin", import.meta.url));
const observerSha256 = createHash("sha256").update(observer).digest("hex");
assert.equal(observerSha256, "27efa14333d33af227636d0f268a8b624d9a34fa9ebf65c614a1a50a7abcbc4c", "Unapproved observer");
const output = resolve(values.output);
await mkdir(dirname(output), { recursive: true });
const file = await open(output, "wx");
const probe = await CortexProbe.connect({ serial: values.serial });
const memory = new SwdMemory(probe);
const { reset: RESET, enable: ENABLE, base: TIM, bit: TIMER_BIT } = timer;
const report = { schemaVersion: 1, source: "physical", scenarioId: `observer-${timerName}-internal-update-v1`, recordedAt: new Date().toISOString(),
    target: { id: "st.stm32f103-medium-density", revision: "0x2003", uid: "0037001f3034310842313039", authenticity: "unverified" },
    probe: await probe.system.info(), observerSha256, halfPeriodUs: 2,
    limitations: `${timerName.toUpperCase()} is reset before and after the test; prior dormant timer state is not restored. Channels and interrupts remain disabled. No pin, clock accuracy or calibrated timing claim.`,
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
    assert.equal(await memory.read32(0x40010800), 0x44444444, "PA0-PA7 are not floating inputs");
    assert.equal((await memory.read32(0x40010804)) & 0xfff, 0x444, "PA8-PA10 are not floating inputs");
    assert.equal((await memory.read32(0x40010c00)) & 0xff00000f, 0x44000004, "PB0/PB6/PB7 are not floating inputs");
    assert.equal((await memory.read32(0x40010c04)) & 0xff, 0x44, "PB8/PB9 are not floating inputs");
    if (timerName === "tim2") {
        assert.equal((await memory.read32(0x40010804)) >>> 28, 8, "TIM2 PA15 is not an input");
        assert.equal(((await memory.read32(0x40010c00)) >>> 12) & 3, 0, "TIM2 PB3 is not an input");
        assert.equal((await memory.read32(0x40010c04)) & 0x0000ff00, 0x00004400, "TIM2 PB10-PB11 are not inputs");
    }
    await checkObserver();
    originalReset = await memory.read32(RESET);
    originalEnable = await memory.read32(ENABLE);
    assert.equal(originalReset & TIMER_BIT, 0, `${timerName} reset is already asserted`);
    assert.equal(originalEnable & TIMER_BIT, 0, `${timerName} is already clocked and may be in use`);
    touched = true;
    await writeVerified(RESET, originalReset | TIMER_BIT);
    await writeVerified(ENABLE, originalEnable | TIMER_BIT);
    await writeVerified(RESET, originalReset);
    report.registers.initialCr1 = await memory.read32(TIM);
    report.registers.initialDier = await memory.read32(TIM + 0x0c);
    report.registers.initialCcer = await memory.read32(TIM + 0x20);
    assert.equal(report.registers.initialCr1, 0);
    assert.equal(report.registers.initialDier, 0);
    assert.equal(report.registers.initialCcer, 0);
    if (timerName === "tim1") {
        report.registers.initialBdtr = await memory.read32(TIM + 0x44);
        assert.equal(report.registers.initialBdtr & 0x8000, 0, "TIM1 main output is enabled");
    }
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
    assert.notEqual(report.registers.runningCnt1, report.registers.runningCnt2, `${timerName} counter did not advance`);
    assert.equal(report.registers.runningSr & 1, 1, `No ${timerName} update flag observed`);
    await writeVerified(TIM, 0);
    report.registers.stoppedCnt1 = await memory.read32(TIM + 0x24);
    report.registers.stoppedCnt2 = await memory.read32(TIM + 0x24);
    assert.equal(report.registers.stoppedCnt1, report.registers.stoppedCnt2, `Stopped ${timerName} counter changed`);
    await writeVerified(TIM + 0x10, 0);
    report.registers.clearedSr = await memory.read32(TIM + 0x10);
    report.registers.finalDier = await memory.read32(TIM + 0x0c);
    report.registers.finalCcer = await memory.read32(TIM + 0x20);
    assert.equal(report.registers.finalDier, 0, "Timer interrupts became enabled");
    assert.equal(report.registers.finalCcer, 0, "Timer channels became enabled");
    if (timerName === "tim1") {
        report.registers.finalBdtr = await memory.read32(TIM + 0x44);
        assert.equal(report.registers.finalBdtr & 0x8000, 0, "TIM1 main output became enabled");
    }
} catch (error) {
    report.error = error instanceof Error ? error.message : String(error);
    process.exitCode = 1;
} finally {
    if (touched) {
        try {
            await writeVerified(RESET, originalReset | TIMER_BIT);
            await writeVerified(ENABLE, originalEnable);
            await writeVerified(RESET, originalReset);
            await checkObserver();
            report.cleanup = `${timerName}-reset-gates-restored-observer-acknowledged`;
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