#!/usr/bin/env node
// @ts-check
"use strict";

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { CortexProbe } from "../src/index.js";
import { SwdMemory } from "../src/swd.js";
import { createStm32Programmer } from "../src/stm32-programmer.js";

const { values } = parseArgs({ options: {
    serial: { type: "string" }, "wicro-root": { type: "string" }, "confirm-write": { type: "boolean" },
    "benchmark-output": { type: "string" }, "expected-uid": { type: "string" }, "skip-identical": { type: "boolean" }
} });
assert.match(values.serial ?? "", /^[0-9a-f]{16}$/i, "Select an explicit probe --serial");
assert.ok(values["confirm-write"], "Pass --confirm-write to authorize erasing occupied STM32 flash pages");
assert.ok(values["wicro-root"], "Provide the existing local Wicro checkout with --wicro-root");
assert.ok(!values["skip-identical"] || values["benchmark-output"], "Use --skip-identical with --benchmark-output");
if (values["benchmark-output"]) assert.match(values["expected-uid"] ?? "", /^[0-9a-f]{24}$/i, "Pin the benchmark target with --expected-uid");
const wicro = await import(pathToFileURL(resolve(values["wicro-root"], "packages/programmers/src/stlink.js")).href);
const image = await readFile(new URL("../../targets/stm32f103c8/pinout-observer/.wicro/build/firmware.bin", import.meta.url));
const probe = await CortexProbe.connect({ serial: values.serial });
const memory = new SwdMemory(probe);
let programming = false;
const flashBase = 0x08000000;
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
try {
    await memory.open();
    const phases = [];
    const polling = process.env.CORTEX_PROBE_STM32_FLASH_POLL === "1";
    const programmer = createStm32Programmer(wicro.StLinkProbe, memory, image,
        event => { if (!values["benchmark-output"]) console.error(event.message); }, {
            onFlashPhase: event => { if (values["benchmark-output"]) phases.push(event); }
        });
    const target = await programmer.identify();
    wicro.validateStm32F103Image(image, target.capacity);
    console.error(`Identified STM32 ID 0x${target.idcode.toString(16)}, ${target.capacity} bytes, UID ${target.uid}`);
    let result;
    if (values["benchmark-output"]) {
        assert.equal(target.uid, values["expected-uid"].toLowerCase(), "Unexpected benchmark target UID");
        const pageBytes = Math.ceil(image.length / 1024) * 1024;
        const started = performance.now();
        const beforeStats = await memory.stats();
        const before = await memory.readMemory(flashBase, pageBytes);
        assert.ok(before.subarray(0, image.length).equals(image), "Benchmark requires the exact installed observer image");
        assert.ok(before.subarray(image.length).every(byte => byte === 0xff), "Benchmark refuses to erase occupied page-tail bytes outside the image");
        const preflightMs = performance.now() - started;
        const programStarted = performance.now();
        if (!values["skip-identical"]) {
            programming = true;
            result = await programmer.writeFlash(image, { capacity: target.capacity, expectedUid: target.uid });
        }
        const programMs = performance.now() - programStarted;
        const verifyStarted = performance.now();
        const after = await memory.readMemory(flashBase, pageBytes);
        assert.ok(after.equals(before), "Independent SWD verification failed");
        assert.ok((await memory.read32(0x40022010)) & 0x80, "Flash controller is not locked");
        programming = false;
        const verificationMs = performance.now() - verifyStarted;
        const afterStats = await memory.stats();
        const totalMs = performance.now() - started;
        const swd = Object.fromEntries(Object.keys(afterStats).map(key => [key, afterStats[key] - beforeStats[key]]));
        const phaseSummary = Object.values(phases.reduce((summary, event) => {
            const tally = (summary[event.phase] ??= { phase: event.phase, events: 0, polls: 0, durationMs: 0 });
            tally.events++;
            tally.polls += event.polls ?? 0;
            tally.durationMs += event.durationMs ?? 0;
            return summary;
        }, {}));
        const report = { schemaVersion: 1, source: "physical", recordedAt: new Date().toISOString(),
            probeSerial: values.serial, targetUid: target.uid, mode: values["skip-identical"] ? "identical-skip" : polling ? "poll" : "fixed-delay",
            imageSha256: digest(image), occupiedPagesSha256: digest(before), bytes: image.length, pageBytes,
            workload: values["skip-identical"] ? "verify installed identical observer; zero flash writes" : "forced rewrite of identical observer; all occupied pages",
            totalMs, preflightMs, programMs, verificationMs, verifiedKiBPerSecond: image.length * 1000 / (1024 * totalMs), swd,
            lockedAfter: true, phaseSummary, result };
        await writeFile(values["benchmark-output"], `${JSON.stringify(report, null, 2)}\n`, { flag: "wx" });
        console.log(JSON.stringify({ mode: report.mode, bytes: report.bytes, totalMs, verifiedKiBPerSecond: report.verifiedKiBPerSecond, swd }));
    } else {
        programming = true;
        result = await programmer.writeFlash(image, { capacity: target.capacity, expectedUid: target.uid });
        programming = false;
        console.log(JSON.stringify({ ...result, imageSha256: digest(image),
            probeSerial: values.serial, optionBytesChanged: false }, null, 2));
    }
} finally {
    if (programming) {
        try {
            await delay(100);
            const status = await memory.read32(0x4002200c);
            if (status & 1) throw new Error("Flash controller remains busy");
            await memory.write32(0x40022010, 0x80);
            if (!((await memory.read32(0x40022010)) & 0x80)) throw new Error("Lock bit not set");
            console.error("STM32 flash controller locked after failure");
        } catch (error) { console.error("WARNING: could not verify STM32 flash lock:", error); }
    }
    await memory.close().catch(error => console.error("SWD release failed:", error));
    await probe.close();
}