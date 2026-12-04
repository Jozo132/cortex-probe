#!/usr/bin/env node
// @ts-check
"use strict";

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { CortexProbe } from "../src/index.js";
import { SwdMemory } from "../src/swd.js";

const { values } = parseArgs({ options: { serial: { type: "string" }, output: { type: "string" } } });
assert.match(values.serial ?? "", /^[0-9a-f]{16}$/i, "Select an explicit probe --serial");
assert.ok(values.output, "Supply a new --output JSON path");
const root = new URL("../../targets/stm32f103c8/pinout-observer/", import.meta.url);
const digest = (/** @type {Uint8Array} */ data) => createHash("sha256").update(data).digest("hex");
const observer = await readFile(new URL(".wicro/build/firmware.bin", root));
const registers = [
    ["CPUID", 0xe000ed00], ["ICSR", 0xe000ed04], ["VTOR", 0xe000ed08], ["AIRCR", 0xe000ed0c],
    ["SCR", 0xe000ed10], ["CCR", 0xe000ed14], ["SHCSR", 0xe000ed24], ["NVIC_ISER0", 0xe000e100],
    ["NVIC_ISPR0", 0xe000e200], ["NVIC_IABR0", 0xe000e300], ["NVIC_IPR0", 0xe000e400],
    ["SYST_RVR", 0xe000e014], ["SYST_CVR", 0xe000e018], ["DBGMCU_IDCODE", 0xe0042000],
    ["FLASH_SIZE", 0x1ffff7e0], ["UID0", 0x1ffff7e8], ["UID1", 0x1ffff7ec], ["UID2", 0x1ffff7f0],
    ["RCC_CR", 0x40021000], ["RCC_CFGR", 0x40021004], ["RCC_CIR", 0x40021008],
    ["RCC_APB2RSTR", 0x4002100c], ["RCC_APB1RSTR", 0x40021010], ["RCC_AHBENR", 0x40021014],
    ["RCC_APB2ENR", 0x40021018], ["RCC_APB1ENR", 0x4002101c], ["RCC_BDCR", 0x40021020], ["RCC_CSR", 0x40021024],
    ["FLASH_ACR", 0x40022000], ["FLASH_SR", 0x4002200c], ["FLASH_CR", 0x40022010],
    ["FLASH_OBR", 0x4002201c], ["FLASH_WRPR", 0x40022020],
    ["GPIOA_CRL", 0x40010800], ["GPIOA_CRH", 0x40010804], ["GPIOA_IDR", 0x40010808], ["GPIOA_ODR", 0x4001080c],
    ["GPIOB_CRL", 0x40010c00], ["GPIOB_CRH", 0x40010c04], ["GPIOB_IDR", 0x40010c08], ["GPIOB_ODR", 0x40010c0c]
];
const probe = await CortexProbe.connect({ serial: values.serial });
const memory = new SwdMemory(probe);
const report = {
    schemaVersion: 1, source: "physical", target: { id: "st.stm32f103-medium-density", revision: "0x2003", uid: "0037001f3034310842313039", authenticity: "unverified" },
    firmwareSha256: digest(observer), scenarioId: "observer-running-register-snapshot-v1",
    stimulus: "SWD read-only snapshot while observer is running; no target data pins driven",
    environment: { recordedAt: new Date().toISOString(), probeSerial: values.serial, probe: await probe.system.info(),
        sourceSha256: digest(await readFile(new URL("main.c", root))), linkerSha256: digest(await readFile(new URL("stm32f103c8.ld", root))),
        halfPeriodUs: 2, limitations: "Running-state values, not independently measured reset state, electrical behavior, or calibrated timing" },
    observations: /** @type {any[]} */ ([]), errors: /** @type {any[]} */ ([]), swd: /** @type {any} */ ({})
};
try {
    await memory.open({ halfPeriodUs: 2 });
    const identity = await memory.readMemory(0x20000000, 8);
    assert.equal(identity.readUInt32LE(0), 0x4350504f, "Observer mailbox identity missing");
    assert.equal(identity.readUInt32LE(4), 1, "Observer mailbox version changed");
    assert.equal(await memory.read32(0xe0042000), 0x20036410, "Unexpected target revision");
    assert.equal((await memory.readMemory(0x1ffff7e8, 12)).toString("hex"), "1f0037000831343039303142", "Unexpected target UID");
    assert.ok((await memory.readMemory(0x08000000, observer.length)).equals(observer), "Target observer image differs from local image");
    for (const [id, address] of registers) {
        /** @type {number[]} */
        const readings = [];
        for (let repetition = 0; repetition < 3; repetition++) {
            try { readings.push(await memory.read32(/** @type {number} */ (address))); }
            catch (error) { report.errors.push({ id, address, repetition, error: error instanceof Error ? error.message : String(error) }); }
        }
        if (readings.length) report.observations.push({ id, address, value: readings[0], uncertainty: 0, unit: "register bits",
            readings, stable: readings.length === 3 && readings.every(value => value === readings[0]) });
    }
    report.swd = { counters: await memory.stats(), recoveries: memory.recoveries, readRetries: memory.readRetries };
} finally {
    await memory.close().catch(() => {});
    await probe.close();
    const output = resolve(values.output);
    await mkdir(dirname(output), { recursive: true });
    await writeFile(output, `${JSON.stringify(report, null, 2)}\n`, { flag: "wx" });
    console.log(output);
}