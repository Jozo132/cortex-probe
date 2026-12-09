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

const { values } = parseArgs({ options: {
    serial: { type: "string" }, output: { type: "string" }, repeats: { type: "string", default: "20" },
    "per-sample-stats": { type: "boolean" }, "clock-hz": { type: "string", multiple: true }
} });
assert.match(values.serial ?? "", /^[0-9a-f]{16}$/i, "Select an explicit probe --serial");
assert.ok(values.output, "Supply a new --output JSON path");
const repeats = Number(values.repeats);
assert.ok(Number.isInteger(repeats) && repeats >= 1 && repeats <= 1000, "--repeats must be 1-1000");
const pioClocks = (values["clock-hz"] ?? []).map(Number);
assert.ok(pioClocks.every(hz => Number.isInteger(hz) && hz >= 1000 && hz <= 5000000), "--clock-hz must be 1000-5000000");
const root = new URL("../../targets/stm32f103c8/pinout-observer/", import.meta.url);
const image = await readFile(new URL(".wicro/build/firmware.bin", root));
const digest = (/** @type {Uint8Array} */ data) => createHash("sha256").update(data).digest("hex");
const probe = await CortexProbe.connect({ serial: values.serial });
const report = {
    schemaVersion: 1, source: "physical", startedAt: new Date().toISOString(), probeSerial: values.serial,
    observerSha256: digest(image), observerSourceSha256: digest(await readFile(new URL("main.c", root))),
    observerLinkerSha256: digest(await readFile(new URL("stm32f103c8.ld", root))),
    conditions: "Shared 3.3 V; no voltage, isolation, external timing or pad measurements. SRAM range is read-only and outside the linked observer's data, mailbox and stack reserve.",
    probe: await probe.system.info(), repeats, perSampleStats: Boolean(values["per-sample-stats"]), settings: /** @type {any[]} */ ([])
};
let baselineSram;
try {
    const settings = (pioClocks.length ? pioClocks : [250000, 500000, 1000000, 2000000, 5000000]).map(clockHz => ({ clockHz }));
    for (const options of settings) {
        const memory = new SwdMemory(probe);
        const setting = { ...options, nominalMaxClockHz: options.clockHz, effectiveRequestedClockHz: 0, clockReductions: 0, samples: /** @type {any[]} */ ([]),
            elapsedMs: 0, success: 0, failures: 0, mismatches: 0, recoveries: 0, readRetries: 0, counters: /** @type {any} */ (null), error: /** @type {string|null} */ (null) };
        report.settings.push(setting);
        const start = performance.now();
        try {
            await memory.open(options);
            for (let iteration = 0; iteration < repeats; iteration++) {
                for (const kind of ["dpid", "cpuid", "flash", "sram"]) {
                    const sample = { iteration, kind, elapsedMs: 0, value: /** @type {string|null} */ (null),
                        matches: /** @type {boolean|null} */ (null), error: /** @type {string|null} */ (null), attempts: /** @type {Record<string, number>|null} */ (null) };
                    const sampleStart = performance.now();
                    const before = values["per-sample-stats"] ? await memory.stats() : null;
                    try {
                        if (kind === "dpid") {
                            const value = await memory.transfer(false, true, 0);
                            sample.value = value.toString(16).padStart(8, "0"); sample.matches = value === 0x1ba01477;
                        } else {
                            const address = kind === "cpuid" ? 0xe000ed00 : kind === "flash" ? 0x08000000 : 0x20000100;
                            const data = await memory.readMemory(address, kind === "cpuid" ? 4 : 64);
                            sample.value = data.toString("hex");
                            if (kind === "cpuid") sample.matches = data.readUInt32LE() === 0x411fc231;
                            else if (kind === "flash") sample.matches = data.equals(image.subarray(0, 64));
                            else { baselineSram ??= Buffer.from(data); sample.matches = data.equals(baselineSram); }
                        }
                        setting.success++;
                        if (!sample.matches) setting.mismatches++;
                    } catch (error) {
                        sample.error = error instanceof Error ? error.message : String(error);
                        setting.failures++;
                    }
                    if (before) {
                        const after = await memory.stats();
                        sample.attempts = Object.fromEntries(Object.keys(before).map(key => [key, (after[key] - before[key]) >>> 0]));
                    }
                    sample.elapsedMs = performance.now() - sampleStart;
                    setting.samples.push(sample);
                }
            }
        } catch (error) {
            setting.error = error instanceof Error ? error.message : String(error);
        } finally {
            setting.elapsedMs = performance.now() - start;
            setting.recoveries = memory.recoveries;
            setting.readRetries = memory.readRetries;
            setting.effectiveRequestedClockHz = memory.clockHz;
            setting.clockReductions = memory.clockReductions;
            try { setting.counters = await memory.stats(); } catch { setting.counters = null; }
            await memory.close().catch(() => {});
        }
        console.error(`${options.clockHz} Hz PIO (final request ${setting.effectiveRequestedClockHz} Hz): ${setting.success} successful samples, ${setting.failures} failed, ${setting.mismatches} mismatches, ${setting.recoveries} recoveries`);
    }
} finally {
    await probe.close();
    const output = resolve(values.output);
    await mkdir(dirname(output), { recursive: true });
    await writeFile(output, `${JSON.stringify({ ...report, finishedAt: new Date().toISOString() }, null, 2)}\n`, { flag: "wx" });
    console.log(output);
}