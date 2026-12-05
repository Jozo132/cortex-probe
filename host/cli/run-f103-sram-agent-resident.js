import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runSramAgentResident } from "../src/stm32-sram-runner.js";

const [serial, expectedUid, directory, expectedAgentSha256, seedText, output, ...extra] = process.argv.slice(2);
assert.ok(serial && expectedUid && directory && expectedAgentSha256 && seedText && output,
    "Usage: run-f103-sram-agent-resident.js SERIAL UID AGENT_DIR AGENT_SHA256 SEED OUTPUT [--case 0..7]");
let selectedCase = null;
if (extra.length) {
    assert.equal(extra.length, 2, "Use only the optional --case INDEX argument");
    assert.equal(extra[0], "--case", "Unknown resident runner option");
    selectedCase = Number(extra[1]);
    assert.ok(Number.isInteger(selectedCase) && selectedCase >= 0 && selectedCase < 8,
        "--case must select one of the eight paired DMA/TIM2 parameter cases (0-7)");
}
const seed = Number(seedText);
assert.ok(Number.isInteger(seed) && seed > 0 && seed <= 0xffffffff, "Use a nonzero uint32 DMA seed");

const dmaCases = [[1, 1], [2, 2], [4, 1], [31, 2], [64, 1], [127, 2], [255, 1], [256, 2]];
const tim2Cases = [[8, 1], [9, 2], [64, 2], [255, 2], [1024, 1], [2048, 1], [4096, 1], [8192, 1]];
const selected = values => selectedCase === null ? values : [values[selectedCase]];
const definitions = [
    { label: "A-dma-fixed", mode: 1, seed, seedMode: 0, cases: selected(dmaCases).map(([itemCount, repetitions]) => ({ itemCount, repetitions })) },
    { label: "B-tim2-legal", mode: 2, seed: 0, seedMode: 0, cases: selected(tim2Cases).map(([itemCount, repetitions]) => ({ itemCount, repetitions })) },
    { label: "A-dma-fixed-repeat", mode: 1, seed, seedMode: 0, cases: selected(dmaCases).map(([itemCount, repetitions]) => ({ itemCount, repetitions })) }
];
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
const capture = await runSramAgentResident({ serial, expectedUid, image, expectedAgentSha256, observerImage,
    observerSha256, addresses, jobs: definitions, jobTimeoutMs: 5000, sessionTimeoutMs: 120000 });
const { resident, ...metadata } = capture;
const resultFields = ["effectiveSeed", "itemCount", "repetitions", "status", "flags", "measurementOverheadCycles",
    "primaryCycles", "secondaryCycles", "expectedChecksum", "forwardChecksum", "reverseChecksum", "timerTicks"];
const results = resident.jobs.flatMap((job, jobIndex) => definitions[jobIndex].cases.map((parameters, caseIndex) => ({
    sequence: job.sequence, batch: definitions[jobIndex].label, index: caseIndex, parameters,
    ...Object.fromEntries(resultFields.map((field, fieldIndex) => [field, job.result.readUInt32LE(112 + caseIndex * 48 + fieldIndex * 4)]))
})));
const report = {
    schemaVersion: 1,
    source: "physical",
    recordedAt: new Date().toISOString(),
    serial,
    seed,
    prng: "xorshift32-v1",
    sequence: definitions.map(({ label }) => label),
    selectedCase,
    addresses,
    ...metadata,
    resident: {
        protocolVersion: resident.protocolVersion,
        maxJobs: resident.maxJobs,
        jobCount: resident.jobCount,
        elapsedMs: resident.elapsedMs,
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
console.log(JSON.stringify({ output, status: 0, cases: report.results.length, jobs: resident.jobCount,
    uploadWriteBytesPerSecond: capture.upload.writeBytesPerSecond,
    residentPayloadBytesPerSecond: resident.payloadBytesPerSecond, cleanup: capture.cleanup }));
