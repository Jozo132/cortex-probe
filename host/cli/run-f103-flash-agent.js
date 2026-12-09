#!/usr/bin/env node
// @ts-check
"use strict";

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { CortexProbe } from "../src/index.js";
import { SwdMemory } from "../src/swd.js";
import { runSramAgent, STM32F103C8_LAYOUT } from "../src/stm32-sram-runner.js";
import { createCampaignProgress } from "../src/campaign-progress.js";
import {
    F103_FLASH_AGENT_AUTHORIZATION as policy,
    assertApprovedFlashSnapshot,
    assertFlashSnapshotRestored,
    assertSuccessfulAgentResult,
    buildAgentRequest,
    createBufferedSramMemory,
    embedAuthorizedPayload,
    parseAgentResult,
    parseAgentSymbols,
    sha256,
    validateFlashAuthorization
} from "../src/f103-flash-agent.js";

const { values } = parseArgs({ options: {
    serial: { type: "string" }, "expected-uid": { type: "string" }, image: { type: "string" },
    "expected-image-sha256": { type: "string" }, "agent-dir": { type: "string" },
    "expected-agent-template-sha256": { type: "string" }, "span-start": { type: "string" },
    "span-length": { type: "string" }, mode: { type: "string" }, "confirm-write": { type: "boolean" },
    output: { type: "string" }, "half-period-us": { type: "string" }, "swd-clock-hz": { type: "string" }, "probe-profile": { type: "string" },
    "discard-sram-on-reset": { type: "boolean" }
} });

function parseInteger(text, label) {
    assert.match(text ?? "", /^(?:0x[0-9a-f]+|[0-9]+)$/i, `${label} must be an unsigned integer`);
    const value = Number(text);
    assert.ok(Number.isSafeInteger(value) && value >= 0 && value <= 0xffffffff, `${label} must fit uint32`);
    return value;
}

for (const name of ["serial", "expected-uid", "image", "expected-image-sha256", "agent-dir",
    "expected-agent-template-sha256", "span-start", "span-length", "mode", "output"]) {
    assert.ok(values[name], `Missing --${name}`);
}
assert.match(values["expected-agent-template-sha256"], /^[0-9a-f]{64}$/i, "Expected agent-template SHA-256 must be 64 hex digits");
assert.match(values["expected-image-sha256"], /^[0-9a-f]{64}$/i, "Expected image SHA-256 must be 64 hex digits");
assert.ok(!(values["half-period-us"] && values["swd-clock-hz"]), "Select either --half-period-us or --swd-clock-hz");
const swdClockHz = values["swd-clock-hz"] === undefined ? undefined : parseInteger(values["swd-clock-hz"], "PIO SWD clock");
const halfPeriodUs = swdClockHz === undefined ? (values["half-period-us"] === undefined ? 2 : parseInteger(values["half-period-us"], "SWD half-period")) : undefined;
assert.ok(halfPeriodUs === undefined || (halfPeriodUs >= 1 && halfPeriodUs <= 5), "SWD half-period must be 1-5 microseconds");
assert.ok(swdClockHz === undefined || (swdClockHz >= 1000 && swdClockHz <= 5000000), "PIO SWD clock must be 1000-5000000 Hz");
const swdOptions = swdClockHz === undefined ? { halfPeriodUs } : { clockHz: swdClockHz };
const probeProfile = values["probe-profile"] ?? "blackpill-bluepill-profile-a";
assert.ok(["blackpill-bluepill-profile-a", "blackpill-connected"].includes(probeProfile), "Select a connected probe profile");

const image = await readFile(resolve(values.image));
const authorization = validateFlashAuthorization({
    serial: values.serial,
    expectedUid: values["expected-uid"],
    image,
    expectedImageSha256: values["expected-image-sha256"],
    spanStart: parseInteger(values["span-start"], "Flash span start"),
    spanLength: parseInteger(values["span-length"], "Flash span length"),
    mode: values.mode,
    confirmWrite: values["confirm-write"]
});
const agentDirectory = resolve(values["agent-dir"]);
const template = await readFile(join(agentDirectory, "agent.bin"));
assert.equal(sha256(template), values["expected-agent-template-sha256"].toLowerCase(),
    "Flash-agent template SHA-256 does not match the supplied digest");
const symbolsOutput = execFileSync("arm-none-eabi-nm", ["-n", join(agentDirectory, "agent.elf")], { encoding: "utf8" });
const symbol = parseAgentSymbols(symbolsOutput);
const payloadStart = symbol("flash_payload_start");
const payloadEnd = symbol("flash_payload_end");
assert.equal(payloadEnd - payloadStart, policy.payloadBytes, "Linked flash-agent payload section has an unexpected size");
const payloadOffset = payloadStart - symbol("vector_start");
const agentImage = embedAuthorizedPayload(template, image, payloadOffset);
const agentSha256 = sha256(agentImage);
const resultAddress = symbol("result_start");
const addresses = {
    loadAddress: symbol("vector_start"), vectorAddress: symbol("vector_start"),
    entryAddress: symbol("entry") | 1, returnTrapAddress: symbol("return_trap") | 1,
    bssStart: symbol("bss_start"), bssLength: symbol("bss_end") - symbol("bss_start"),
    stackBottom: symbol("stack_bottom"), stackPointer: symbol("stack_top"),
    resultAddress, resultLength: symbol("result_end") - resultAddress,
    completionAddress: resultAddress, completionValue: policy.completionMagic
};
assert.equal(addresses.resultLength, policy.mailboxBytes);
const request = buildAgentRequest(authorization);
const pageBytes = policy.pageBytes * policy.pageCount;
const outputPath = resolve(values.output);
const started = performance.now();
const probe = await CortexProbe.connect({ serial: authorization.serial });
const swdTrace = [];
const swdTraffic = {};
let activeTraffic;
const requestProbe = probe.request.bind(probe);
probe.request = (command, payload, options) => {
    if (activeTraffic && (command === 0x0402 || command === 0x0404)) {
        activeTraffic.roundTrips++;
        activeTraffic.payloadBytes += payload.length;
        activeTraffic.requestedTransactions += command === 0x0402 ? 1 : payload[0];
    }
    return requestProbe(command, payload, options);
};
const session = `${authorization.serial}:${process.pid}`;
const trace = (phase, caller, event, details) => {
    const record = { phase, caller, session, event, ...details };
    swdTrace.push(record);
    console.error(JSON.stringify(record));
};
const phaseMemory = (phase, caller) => new class extends SwdMemory {
    acquired = false;

    async open(options) {
        const before = await probe.system.diagnostics();
        activeTraffic = swdTraffic[phase] = { roundTrips: 0, payloadBytes: 0, requestedTransactions: 0 };
        trace(phase, caller, "SWD_BEGIN attempt", { mode: before.mode, stopped: before.stopped,
            owner: before.mode === 0 ? "none (Replay)" : "not exposed before acquisition" });
        try {
            await super.open(options);
        } catch (error) {
            trace(phase, caller, "SWD open failed", { command: error.command, status: error.status });
            throw error;
        }
        this.acquired = true;
        trace(phase, caller, "SWD acquired", { owner: "Master (SWD select and transfers verified)" });
    }

    async close() {
        try {
            if (this.acquired) {
                swdTraffic[phase].effectiveRequestedClockHz = this.clockHz;
                swdTraffic[phase].clockReductions = this.clockReductions;
                swdTraffic[phase].firmware = await this.stats();
            }
        } finally {
            await super.close();
            activeTraffic = undefined;
        }
        const after = await probe.system.diagnostics();
        trace(phase, caller, "SWD released", { mode: after.mode, stopped: after.stopped,
            owner: after.mode === 0 ? "none (Replay)" : "not exposed after release" });
    }
}(probe);
let preflightMemory = phaseMemory("preflight", "flash CLI");
const memory = createBufferedSramMemory(phaseMemory("execution", "runSramAgent"));
let verificationMemory;
const progress = createCampaignProgress();
probe.on("response", progress.response);

try {
    progress.phase("flash agent preflight");
    for (let pin = 0; pin <= 28; pin++) {
        assert.equal((await probe.gpio.status(pin)).driver, 0, `GP${pin} has an active drive owner`);
    }
    await preflightMemory.open(swdOptions);
    assert.equal(await preflightMemory.read32(STM32F103C8_LAYOUT.deviceIdAddress), policy.deviceId, "Unexpected STM32F1 debug ID");
    assert.equal((await preflightMemory.readMemory(STM32F103C8_LAYOUT.uidAddress, 12)).toString("hex"),
        authorization.expectedUid, "Unexpected STM32 UID");
    assert.ok((await preflightMemory.read32(0x40022010) & 0x80) !== 0, "Flash controller must be locked before the job");
    const preflightStarted = performance.now();
    const before = await preflightMemory.readMemory(policy.flashBase, pageBytes);
    const preflight = assertApprovedFlashSnapshot(image, before);
    const preflightMs = performance.now() - preflightStarted;
    await preflightMemory.close();
    preflightMemory = undefined;
    let beforeResume;
    const runStarted = performance.now();
    const capture = await runSramAgent({
        progress,
        serial: authorization.serial,
        expectedUid: authorization.expectedUid,
        expectedProbeProfile: probeProfile,
        image: agentImage,
        expectedAgentSha256: agentSha256,
        observerImage: image,
        observerSha256: policy.imageSha256,
        addresses,
        request,
        memory,
        halfPeriodUs,
        swdClockHz,
        resetObserverAfterAgent: values["discard-sram-on-reset"] === true,
        discardSramOnReset: values["discard-sram-on-reset"] === true,
        timeoutMs: 30000,
        pollIntervalMs: 2,
        quietMs: 100,
        beforeObserverResume: async liveMemory => {
            const verifiedAt = performance.now();
            assert.ok(await liveMemory.read32(STM32F103C8_LAYOUT.dhcsr) & (1 << 17),
                "Observer must remain halted before flash verification");
            const verified = await liveMemory.readMemory(policy.flashBase, pageBytes);
            const restoredSnapshotSha256 = assertFlashSnapshotRestored(before, verified);
            assert.ok((await liveMemory.read32(0x40022010) & 0x80) !== 0,
                "Flash controller must be locked before observer resume");
            beforeResume = { restoredSnapshotSha256, ms: performance.now() - verifiedAt, flashLocked: true };
        }
    });
    const runMs = performance.now() - runStarted;
    const agentResult = parseAgentResult(capture.result);
    assertSuccessfulAgentResult(agentResult, authorization.mode);

    progress.phase("flash agent postflight");
    verificationMemory = phaseMemory("postflight", "flash CLI");
    await verificationMemory.open(swdOptions);
    const postflightStarted = performance.now();
    assert.equal(await verificationMemory.read32(STM32F103C8_LAYOUT.deviceIdAddress), policy.deviceId);
    assert.equal((await verificationMemory.readMemory(STM32F103C8_LAYOUT.uidAddress, 12)).toString("hex"),
        authorization.expectedUid);
    const after = await verificationMemory.readMemory(policy.flashBase, pageBytes);
    const postflight = assertApprovedFlashSnapshot(image, after);
    const afterSha256 = assertFlashSnapshotRestored(before, after);
    assert.ok((await verificationMemory.read32(0x40022010) & 0x80) !== 0,
        "Independent postflight check found the flash controller unlocked");
    const postflightMs = performance.now() - postflightStarted;
    await verificationMemory.close();
    verificationMemory = undefined;
    const elapsedMs = performance.now() - started;
    const report = {
        schemaVersion: 1,
        source: "physical",
        recordedAt: new Date().toISOString(),
        mode: authorization.mode,
        probeSerial: authorization.serial,
        probeProfile,
        swd: capture.swd,
        targetState: values["discard-sram-on-reset"] ? "discard-sram-and-reset" : "preserve-sram-and-core",
        targetUid: authorization.expectedUid,
        deviceId: policy.deviceId,
        imageSha256: authorization.imageSha256,
        agentTemplateSha256: values["expected-agent-template-sha256"].toLowerCase(),
        agentSha256,
        flashSpan: { address: authorization.flashAddress, bytes: authorization.imageLength, pages: policy.pageCount },
        preflight: { sha256: preflight.sha256, ms: preflightMs },
        agentRunMs: runMs,
        elapsedMs,
        verifiedKiBPerSecond: authorization.imageLength * 1000 / (1024 * elapsedMs),
        upload: capture.upload,
        uploadWrites: memory.writeStats(),
        swdTrace,
        swdTraffic,
        beforeResume,
        swdTransactionsPerImageKiB: Object.values(swdTraffic).reduce((total, counters) =>
            total + counters.requestedTransactions, 0) * 1024 / authorization.imageLength,
        agent: {
            pagesErased: agentResult.pagesErased,
            halfwordsProgrammed: agentResult.halfwordsProgrammed,
            flashPollReads: agentResult.flashPollReads,
            sourceCrc32: agentResult.sourceCrc32,
            readbackCrc32: agentResult.readbackCrc32,
            preservedTailCrc32: agentResult.preservedTailCrc32,
            flashLocked: Boolean(agentResult.flashLocked)
        },
        postflight: { sha256: postflight.sha256, restoredSnapshotSha256: afterSha256, ms: postflightMs },
        cleanup: capture.cleanup,
        safety: { optionBytesChanged: false, massEraseUsed: false, fullPageReadbackVerified: true }
    };
    await writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`, { flag: "wx" });
    console.log(JSON.stringify({ output: outputPath, mode: report.mode, pagesErased: agentResult.pagesErased,
        halfwordsProgrammed: agentResult.halfwordsProgrammed, flashPollReads: agentResult.flashPollReads,
        flashLocked: report.agent.flashLocked, cleanup: report.cleanup }));
} catch (error) {
    progress.failure(error);
    throw error;
} finally {
    try {
        if (verificationMemory) await verificationMemory.close().catch(error => console.error("Postflight SWD release failed:", error));
        if (preflightMemory) await preflightMemory.close().catch(error => console.error("Preflight SWD release failed:", error));
        await probe.close();
    } finally {
        probe.off("response", progress.response);
        progress.close();
    }
}