import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { stm32f103c8 } from "../src/firmware-profile.js";

const [fixturePath, binaryPath, outputPath, ...extra] = process.argv.slice(2);
assert.ok(fixturePath && binaryPath && !extra.length, "Usage: replay-f103-sram-agent.js FIXTURE AGENT.bin [REPORT]");
const fixture = JSON.parse(await readFile(fixturePath, "utf8"));
const binary = await readFile(binaryPath);
const wasm = await readFile(new URL("../../tools/cortex-emu/wasm/dist/cortex_emu.wasm", import.meta.url));
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
assert.equal(fixture.source, "physical");
assert.equal(fixture.schemaVersion, 1);
assert.equal(fixture.agentSha256, digest(binary), "SRAM image must match physical capture");
assert.equal(fixture.state, 2);
assert.equal(fixture.status, 0);
const { addresses } = fixture;
const request = Buffer.from(fixture.rawMailbox, "base64");
assert.equal(request.length, 512);
assert.equal(request.readUInt32LE(0), addresses.completionValue);
request.writeUInt32LE(0, 0);
request.writeUInt32LE(0, 16);
request.writeUInt32LE(0, 20);
request.fill(0, 112);
const { instance: { exports: emu } } = await WebAssembly.instantiate(wasm, { env: { cortex_emu_custom_v1: () => 0 } });
emu.initialize();
const handle = emu.cortex_emu_create();
assert.ok(handle);
try {
    assert.ok(stm32f103c8.configure(emu, handle));
    emu.cortex_emu_load_flash(handle, 0, addresses.stackPointer);
    emu.cortex_emu_load_flash(handle, 4, addresses.entryAddress);
    emu.cortex_emu_reset(handle);
    const observedClock = fixture.clockSnapshot;
    const modelResetClock = observedClock ? stm32f103c8.restoreObservedClock(emu, handle, observedClock) : null;
    const write = (address, bytes) => {
        const padded = Buffer.alloc((bytes.length + 3) & ~3);
        bytes.copy(padded);
        for (let offset = 0; offset < padded.length; offset += 4) {
            emu.cortex_emu_write32(handle, address + offset, padded.readUInt32LE(offset));
        }
    };
    write(addresses.loadAddress, binary);
    write(addresses.resultAddress, request);
    emu.cortex_emu_write32(handle, 0xe000ed08, addresses.vectorAddress);
    emu.cortex_emu_set_reg(handle, 14, addresses.returnTrapAddress);
    const cycles = emu.cortex_emu_run(handle, 800000);
    const read = offset => emu.cortex_emu_read32(handle, addresses.resultAddress + offset) >>> 0;
    const completed = read(0) === addresses.completionValue;
    const compareFields = ["effectiveSeed", "itemCount", "repetitions", "status", "flags",
        "measurementOverheadCycles", "primaryCycles", "secondaryCycles", "expectedChecksum", "forwardChecksum", "reverseChecksum", "timerTicks"];
    const timingFields = new Set(["measurementOverheadCycles", "primaryCycles", "secondaryCycles"]);
    if (fixture.mode !== "chain" && fixture.mode !== "dwt") timingFields.add("timerTicks");
    const packedSamples = ["expectedChecksum", "forwardChecksum", "reverseChecksum", "timerTicks"];
    const functional = [], timing = [], sampleDifferences = [], clockDifferences = [], modeledTiming = [];
    if (completed) {
        for (const [offset, field] of [[16, "state"], [20, "status"]]) {
            if (fixture[field] !== read(offset)) functional.push({ field, expected: fixture[field], actual: read(offset) });
        }
        for (const [index, expected] of fixture.results.entries()) {
            const modeled = Object.fromEntries(compareFields.map((field, fieldIndex) =>
                [field, read(112 + index * 48 + fieldIndex * 4)]));
            if (fixture.mode === "chain" || fixture.mode === "dwt") {
                modeledTiming.push({ index, ...Object.fromEntries([...timingFields].map(field => [field, modeled[field]])) });
            }
            for (const field of compareFields) {
                const actual = modeled[field];
                if (actual === expected[field]) continue;
                if (fixture.mode === "chain" && packedSamples.includes(field)) {
                    const count = (expected.parameters.repetitions >> 3) & 15;
                    for (const shift of [0, 16]) {
                        const sample = packedSamples.indexOf(field) * 2 + shift / 16;
                        const measured = (expected[field] >>> shift) & 0xffff;
                        const modeledSample = (actual >>> shift) & 0xffff;
                        if (measured === modeledSample) continue;
                        (sample < count ? sampleDifferences : functional).push({ index, sample,
                            expected: measured, actual: modeledSample });
                    }
                } else if (fixture.mode === "dwt" && ["reverseChecksum", "timerTicks"].includes(field)) {
                    clockDifferences.push({ index, field: field === "timerTicks" ? "rccCsr" : "rccCr",
                        expected: expected[field], actual });
                } else if (timingFields.has(field)) timing.push({ index, field, observedWindow: [expected[field], expected[field]], actual });
                else functional.push({ index, field, expected: expected[field], actual });
            }
        }
    }
    const report = { schemaVersion: 1, mode: fixture.mode, seed: fixture.seed, agentSha256: digest(binary),
        wasmSha256: digest(wasm), cycles, completed, rowsCompared: completed ? fixture.results.length : 0,
        observedClock: observedClock ?? null, modelResetClock,
        modelState: completed ? read(16) : null, modelStatus: completed ? read(20) : null,
        firstFunctionalDifference: functional[0] ?? null, functionalDifferences: functional.length,
        firstCaseDifference: functional.find(entry => entry.index !== undefined) ?? null,
        firstTimingDifference: timing[0] ?? null, timingDifferences: timing.length,
        ...(fixture.mode === "chain" ? { firstSampleDifference: sampleDifferences[0] ?? null,
            sampleDifferences: sampleDifferences.length } : {}),
        ...(fixture.mode === "dwt" ? { firstClockDifference: clockDifferences[0] ?? null,
            clockDifferences: clockDifferences.length } : {}),
        ...(modeledTiming.length ? { modeledTiming } : {}),
        timingPolicy: "Observed singleton intervals are diagnostic only; not calibrated tolerance limits" };
    if (outputPath) await writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`, { flag: "wx" });
    console.log(JSON.stringify(report));
    process.exitCode = !completed ? 2 : functional.length ? 1 : 0;
} finally {
    emu.cortex_emu_destroy(handle);
}