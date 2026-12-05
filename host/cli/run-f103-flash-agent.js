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
    output: { type: "string" }, "half-period-us": { type: "string" }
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
const halfPeriodUs = values["half-period-us"] === undefined ? 2 : parseInteger(values["half-period-us"], "SWD half-period");
assert.ok(halfPeriodUs >= 1 && halfPeriodUs <= 5, "SWD half-period must be 1-5 microseconds");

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
const probe = await CortexProbe.connect({ serial: authorization.serial });
const memory = createBufferedSramMemory(new SwdMemory(probe));
let runnerStarted = false;
let verificationMemory;

try {
    await memory.open({ halfPeriodUs });
    assert.equal(await memory.read32(STM32F103C8_LAYOUT.deviceIdAddress), policy.deviceId, "Unexpected STM32F1 debug ID");
    assert.equal((await memory.readMemory(STM32F103C8_LAYOUT.uidAddress, 12)).toString("hex"),
        authorization.expectedUid, "Unexpected STM32 UID");
    assert.ok((await memory.read32(0x40022010) & 0x80) !== 0, "Flash controller must be locked before the job");
    const preflightStarted = performance.now();
    const before = await memory.readMemory(policy.flashBase, pageBytes);
    const preflight = assertApprovedFlashSnapshot(image, before);
    const preflightMs = performance.now() - preflightStarted;
    runnerStarted = true;
    const runStarted = performance.now();
    const capture = await runSramAgent({
        serial: authorization.serial,
        expectedUid: authorization.expectedUid,
        image: agentImage,
        expectedAgentSha256: agentSha256,
        observerImage: image,
        observerSha256: policy.imageSha256,
        addresses,
        request,
        memory,
        halfPeriodUs,
        timeoutMs: 30000,
        pollIntervalMs: 2,
        quietMs: 100
    });
    const runMs = performance.now() - runStarted;
    const agentResult = parseAgentResult(capture.result);
    assertSuccessfulAgentResult(agentResult, authorization.mode);

    verificationMemory = new SwdMemory(probe);
    await verificationMemory.open({ halfPeriodUs });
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
    const report = {
        schemaVersion: 1,
        source: "physical",
        recordedAt: new Date().toISOString(),
        mode: authorization.mode,
        probeSerial: authorization.serial,
        targetUid: authorization.expectedUid,
        deviceId: policy.deviceId,
        imageSha256: authorization.imageSha256,
        agentTemplateSha256: values["expected-agent-template-sha256"].toLowerCase(),
        agentSha256,
        flashSpan: { address: authorization.flashAddress, bytes: authorization.imageLength, pages: policy.pageCount },
        preflight: { sha256: preflight.sha256, ms: preflightMs },
        agentRunMs: runMs,
        upload: capture.upload,
        uploadWrites: memory.writeStats(),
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
} finally {
    if (verificationMemory) await verificationMemory.close().catch(error => console.error("Postflight SWD release failed:", error));
    await memory.close().catch(error => console.error(`${runnerStarted ? "Runner" : "Preflight"} SWD release failed:`, error));
    await probe.close();
}