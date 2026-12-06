import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runSramAgentResident } from "../src/stm32-sram-runner.js";
import { withCampaignProgress } from "../src/campaign-progress.js";

const [serial, expectedUid, directory, expectedAgentSha256, seedText, output, ...extra] = process.argv.slice(2);
assert.ok(serial && expectedUid && directory && expectedAgentSha256 && seedText && output,
    "Usage: run-f103-sram-agent-resident.js SERIAL UID AGENT_DIR AGENT_SHA256 SEED OUTPUT [--case 0..7 | --qualify | --chain | --timing]");
const qualify = extra.length === 1 && extra[0] === "--qualify";
const chain = extra.length === 1 && extra[0] === "--chain";
const timing = extra.length === 1 && extra[0] === "--timing";
let selectedCase = null;
if (extra.length && !qualify && !chain && !timing) {
    assert.equal(extra.length, 2, "Use only the optional --case INDEX argument");
    assert.equal(extra[0], "--case", "Unknown resident runner option");
    selectedCase = Number(extra[1]);
    assert.ok(Number.isInteger(selectedCase) && selectedCase >= 0 && selectedCase < 8,
        "--case must select one of the eight paired DMA/TIM2 parameter cases (0-7)");
}
const seed = Number(seedText);
assert.ok(Number.isInteger(seed) && seed > 0 && seed <= 0xffffffff, "Use a nonzero uint32 DMA seed");
if (qualify) assert.equal(seed, 1831565813, "Qualification requires the original fixed DMA seed");

const dmaCases = [[1, 1], [2, 2], [4, 1], [31, 2], [64, 1], [127, 2], [255, 1], [256, 2]];
const tim2Cases = [[8, 1], [9, 2], [64, 2], [255, 2], [1024, 1], [2048, 1], [4096, 1], [8192, 1]];
const selected = values => selectedCase === null ? values : [values[selectedCase]];
const dma = (label, batchSeed, cases = selected(dmaCases)) => ({ label, mode: 1, seed: batchSeed, seedMode: 0,
    cases: cases.map(([itemCount, repetitions]) => ({ itemCount, repetitions })) });
const legacyDefinitions = [
    dma("A-dma-fixed", seed),
    { label: "B-tim2-legal", mode: 2, seed: 0, seedMode: 0, cases: selected(tim2Cases).map(([itemCount, repetitions]) => ({ itemCount, repetitions })) },
    dma("A-dma-fixed-repeat", seed)
];
const chainCases = (label, tuples) => ({ label, mode: 3, seed: 0, cases: tuples.map(
    ([prescaler, period, count, sampleTime, dwt]) => ({ itemCount: period,
        repetitions: prescaler | (count << 3) | (sampleTime << 7) | (dwt << 10) })) });
const fixedChain = chainCases("chain-fixed", [[0, 2048, 1, 5, 1], [1, 1280, 4, 6, 1],
    [3, 768, 8, 7, 1], [0, 2304, 4, 7, 0], [1, 1024, 8, 5, 0], [3, 640, 1, 6, 0]]);
const heldChain = chainCases("chain-held-out", [[0, 2816, 8, 6, 1], [1, 1536, 1, 7, 0],
    [3, 832, 4, 5, 0], [7, 384, 2, 7, 1], [7, 320, 6, 6, 1], [7, 288, 3, 5, 0]]);
const definitions = chain ? [fixedChain, heldChain, { ...fixedChain, label: "chain-fixed-repeat" },
    { ...heldChain, label: "chain-held-out-repeat" }] : timing ? ["dwt-first", "dwt-repeat"].map(label => ({
        label, mode: 4, seed: 0, cases: [0, 8, 16, 32].map(itemCount => ({ itemCount, repetitions: 1 }))
    })) : legacyDefinitions;
if (qualify) definitions.push(dma("dma-original-held-out", 1584341630), dma("dma-expanded-fixed", 0x12345678),
    dma("dma-expanded-held-out", 0xc98e7a53), dma("dma-expanded-replay", 0xc98e7a53, [[256, 2]]));
const symbols = new Map(execFileSync("arm-none-eabi-nm", ["-n", join(directory, "agent.elf")], { encoding: "utf8" })
    .split("\n").map(line => line.match(/^([0-9a-f]+) \w (_agent_\w+)$/)).filter(Boolean)
    .map(([, address, name]) => [name, Number.parseInt(address, 16)]));
const symbol = name => {
    assert.ok(symbols.has(`_agent_${name}`), `Missing agent symbol ${name}`);
    return symbols.get(`_agent_${name}`);
};
const resultAddress = symbol("result_start");
const addresses = {
    loadAddress: symbol("vector_start"), vectorAddress: symbol("vector_start"),
    entryAddress: symbol("entry") | 1, returnTrapAddress: symbol("return_trap") | 1,
    bssStart: symbol("bss_start"), bssLength: symbol("bss_end") - symbol("bss_start"),
    stackBottom: symbol("stack_bottom"), stackPointer: symbol("stack_top"),
    resultAddress, resultLength: symbol("result_end") - resultAddress,
    completionAddress: resultAddress, completionValue: 0x5352414d,
};
assert.equal(addresses.resultLength, 512);
const image = await readFile(join(directory, "agent.bin"));
const observerImage = await readFile(new URL("../../targets/stm32f103c8/pinout-observer/.wicro/build/firmware.bin", import.meta.url));
const observerSha256 = "9f6693551c9402a870e25bb608e7eb7c26ee9b3343057d23c924d1ed8dd75375";
const jobTimeoutMs = 5000;
const sessionTimeoutMs = 120000;
const capture = await withCampaignProgress(progress => runSramAgentResident({ progress, serial, expectedUid, image,
    expectedAgentSha256, observerImage, observerSha256, addresses, jobs: definitions, jobTimeoutMs, sessionTimeoutMs }));
const { resident, ...metadata } = capture;
const resultFields = ["effectiveSeed", "itemCount", "repetitions", "status", "flags", "measurementOverheadCycles",
    "primaryCycles", "secondaryCycles", "expectedChecksum", "forwardChecksum", "reverseChecksum", "timerTicks"];
const results = resident.jobs.flatMap((job, jobIndex) => definitions[jobIndex].cases.map((parameters, caseIndex) => ({
    sequence: job.sequence, batch: definitions[jobIndex].label, index: caseIndex, parameters,
    ...Object.fromEntries(resultFields.map((field, fieldIndex) => [field, job.result.readUInt32LE(112 + caseIndex * 48 + fieldIndex * 4)]))
})));
const functionalFields = resultFields.filter(field => !field.endsWith("Cycles") && field !== "timerTicks");
const functionsFor = sequence => results.filter(row => row.sequence === sequence)
    .map(row => functionalFields.map(field => row[field]));
if (!chain && !timing) assert.deepEqual(functionsFor(1), functionsFor(3), "Fixed-seed A–B–A functional mismatch");
const chainObservations = chain ? results.map(row => {
    const packed = row.parameters.repetitions;
    const conversionCount = (packed >> 3) & 15;
    const samples = [row.expectedChecksum, row.forwardChecksum, row.reverseChecksum, row.timerTicks]
        .flatMap(pair => [pair & 0xffff, pair >>> 16]);
    assert.equal(row.itemCount, conversionCount, "Unexpected DMA sample count");
    assert.equal(row.repetitions, 1, "Expected one completion IRQ");
    assert.equal(row.effectiveSeed & 0x0a, 2, "Expected TCIF1 without TEIF1");
    assert.equal(row.flags & 0x37, 0x37, "Missing chain, count or guard verification");
    assert.ok(samples.slice(0, conversionCount).every(sample => sample <= 4095), "ADC sample outside 12-bit range");
    return { batch: row.batch, sequence: row.sequence, index: row.index, divisor: (packed & 7) + 1,
        periodTicks: row.parameters.itemCount, conversionCount, sampleTimeCode: (packed >> 7) & 7,
        dmaFlags: row.effectiveSeed, irqCount: row.repetitions, flags: row.flags,
        samples: samples.slice(0, conversionCount), dwt: (packed & 1024) ? {
            readOverheadCycles: row.measurementOverheadCycles, timerStartToIrqCycles: row.primaryCycles,
            timerStartToCompletionCycles: row.secondaryCycles } : null };
}) : undefined;
const timingObservations = timing ? results.map(row => {
    assert.equal(row.flags, 1, "DWT block did not complete");
    assert.equal(row.expectedChecksum, 0, "NOP changed the register");
    assert.equal(row.forwardChecksum, row.parameters.itemCount, "ALU instruction count mismatch");
    return { sequence: row.sequence, length: row.itemCount, readOverheadCycles: row.measurementOverheadCycles,
        nopCycles: row.primaryCycles, aluCycles: row.secondaryCycles, rccCr: row.reverseChecksum,
        rccCsr: row.timerTicks };
}) : undefined;
const steadyJobs = resident.jobs.slice(1);
const steadyCases = steadyJobs.reduce((total, job) => total + job.caseCount, 0);
const report = {
    schemaVersion: 1,
    source: "physical",
    recordedAt: new Date().toISOString(),
    serial,
    seed,
    prng: "xorshift32-v1",
    sequence: definitions.map(({ label }) => label),
    selectedCase,
    functionalEquality: !chain && !timing ? { sequences: [1, 3], fields: functionalFields, equal: true } : undefined,
    chainObservations,
    timingObservations,
    addresses,
    ...metadata,
    resident: {
        protocolVersion: resident.protocolVersion,
        maxJobs: resident.maxJobs,
        jobCount: resident.jobCount,
        elapsedMs: resident.elapsedMs,
        sessionTimeoutMs,
        steadyState: {
            cases: steadyCases,
            casesPerSecond: steadyCases * 1000 / steadyJobs.reduce((total, job) =>
                total + job.requestWriteMs + job.requestVerifyMs + job.roundTripMs, 0),
            drainMs: steadyJobs.reduce((total, job) => total + job.resultReadMs, 0),
            rateBasis: "Verified host cases per second after first job; includes request and result transfer"
        },
        requestBytes: resident.requestBytes,
        resultBytes: resident.resultBytes,
        payloadBytes: resident.payloadBytes,
        mailboxTransferMs: resident.mailboxTransferMs,
        rateBasis: "useful request+result bytes divided by block write, verify-read, and result-read time; excludes sequence commits and polling",
        payloadBytesPerSecond: resident.payloadBytesPerSecond,
        endToEndPayloadBytesPerSecond: resident.endToEndPayloadBytesPerSecond,
        jobsPerSecond: resident.jobsPerSecond,
        jobs: resident.jobs.map((job, index) => ({
            sequence: job.sequence,
            batch: definitions[index].label,
            seed: definitions[index].seed,
            deadlineMs: jobTimeoutMs,
            mode: job.mode,
            caseCount: job.caseCount,
            requestChecksum: job.requestChecksum,
            resultChecksum: job.resultChecksum,
            requestWriteMs: job.requestWriteMs,
            requestVerifyMs: job.requestVerifyMs,
            resultReadMs: job.resultReadMs,
            roundTripMs: job.roundTripMs,
            rawRequest: job.request.toString("base64"),
            rawResult: job.result.toString("base64")
        }))
    },
    results
};
await writeFile(output, `${JSON.stringify(report, null, 2)}\n`, { flag: "wx" });
const replayJobs = qualify ? [resident.jobs.at(-1)] : chain || timing ? resident.jobs.slice(0, 2) : [];
for (const job of replayJobs) {
    const fixture = { schemaVersion: 1, source: "physical", mode: chain ? "chain" : timing ? "dwt" : "dma",
        state: 2, status: 0, serial, addresses, ...metadata, seed: definitions[job.sequence - 1].seed, batch: job.sequence,
        resultChecksum: job.resultChecksum, rawMailbox: job.result.toString("base64"),
        results: results.filter(row => row.sequence === job.sequence) };
    await writeFile(`${output}${qualify ? ".case" : `.batch-${job.sequence}`}.json`,
        `${JSON.stringify(fixture, null, 2)}\n`, { flag: "wx" });
}
console.log(JSON.stringify({ output, status: 0, cases: report.results.length, jobs: resident.jobCount,
    uploadWriteBytesPerSecond: capture.upload.writeBytesPerSecond,
    residentPayloadBytesPerSecond: resident.payloadBytesPerSecond, cleanup: capture.cleanup }));
