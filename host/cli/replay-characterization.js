import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { compareExperiment, definition } from "../src/experiment.js";
import { executeMailbox, replayAdcStatus } from "../src/emulator-experiment.js";

const [fixturePath, emulator] = process.argv.slice(2);
const [mode, output] = process.argv.slice(4);
assert.ok(fixturePath && emulator && [undefined, "--differential", "--verify-profile-a", "--verify-all"].includes(mode) && process.argv.length <= 6,
    "Usage: replay-characterization.js EVIDENCE[.gz] EMULATOR_TEST_EXECUTABLE_OR_ADC_WASM [--differential|--verify-profile-a|--verify-all [REPORT]]");
const input = await readFile(fixturePath);
const evidence = JSON.parse(fixturePath.endsWith(".gz") ? gunzipSync(input) : input);
assert.equal(evidence.schemaVersion, 1, "Unsupported characterization evidence version");
const adcStatusFixture = evidence.scenarioId === "observer-adc1-vrefint-v1";
const image = adcStatusFixture ? null : Buffer.from(evidence.targetImage.base64, "base64");
if (image) assert.equal(createHash("sha256").update(image).digest("hex"), evidence.targetImage.sha256);
if (adcStatusFixture) {
    assert.notEqual(mode, "--verify-profile-a", "Use --verify-all for the standalone ADC1 status fixture");
    const wasm = await readFile(emulator);
    const result = await replayAdcStatus(wasm, evidence);
    const report = { schemaVersion: 1, scenarioId: evidence.scenarioId, wasmSha256: createHash("sha256").update(wasm).digest("hex"),
        input: "recorded ADC code supplied to the model; not an analog comparison", ...result };
    if (output) await writeFile(output, `${JSON.stringify(report)}\n`);
    console.log(JSON.stringify({ ...report, observed: undefined, statuses: result.observed?.slice(0, 5)
        .filter(({ state }) => state).map(({ value }) => value) }, null, 2));
    if (result.outcome !== "match") process.exitCode = 1;
} else if (mode) {
    const started = performance.now();
    const plans = evidence.frames.map(definition);
    const experiments = plans.flatMap(plan => plan.experiment ? [plan.experiment] : []);
    const rows = experiments.length ? await executeMailbox(emulator, image, experiments) : [];
    const outcomes = {};
    let cursor = 0;
    const cases = evidence.frames.map((frame, index) => {
        const plan = plans[index];
        const suite = frame.suite ?? frame.direction;
        const result = plan.experiment ? compareExperiment(frame, plan, rows[cursor++]) : { outcome: "unsupported", reason: plan.unsupported };
        const counts = outcomes[suite] ??= { match: 0, mismatch: 0, unsupported: 0, inconclusive: 0 };
        ++counts[result.outcome];
        return { index, suite, sequence: frame.sequence, ...result };
    });
    const report = { schemaVersion: 1, profile: "STM32F103", targetImageSha256: evidence.targetImage.sha256,
        virtualClockHz: 8000000, durationMs: performance.now() - started, outcomes, cases };
    if (output) await writeFile(output, `${JSON.stringify(report)}\n`);
    const framesPerSecond = rows.length * 1000 / report.durationMs;
    console.log(JSON.stringify({ frames: cases.length, executed: rows.length, framesPerSecond, outcomes, output }, null, 2));
    if (mode === "--verify-profile-a") {
        assert.equal(cases.length, 476);
        assert.equal(rows.length, cases.length);
        assert.equal(cases.filter(entry => entry.outcome === "match").length, 468);
        assert.ok(cases.every(entry => entry.outcome === "match" || (entry.outcome === "inconclusive" &&
            entry.reason === "No independent virtual VREFINT reference" && evidence.frames[entry.index].channel === 17)));
    }
    if (mode === "--verify-all") assert.ok(cases.length && cases.every(entry => entry.outcome === "match"), "Fixture did not produce only matches");
    if (cases.some(entry => entry.outcome === "mismatch")) process.exitCode = 1;
} else {
    await replayAlu();
}

async function replayAlu() {
    const frames = evidence.frames.filter(frame => frame.suite === "cpu").slice(0, 8);
    assert.equal(frames.length, 8);
    const words = [0x4350414c];
    for (const [operation, frame] of frames.entries()) {
        assert.equal(frame.operation, operation);
        assert.equal(frame.target.status, 1);
        const observed = Buffer.from(frame.results, "base64");
        assert.equal(observed.length, frame.operands.length * 8);
        words.push(frame.operands.length);
        for (const [index, [left, right]] of frame.operands.entries()) {
            words.push(left, right, observed.readUInt32LE(index * 8), observed.readUInt32LE(index * 8 + 4));
        }
    }
    const vector = Buffer.alloc(words.length * 4);
    for (const [index, word] of words.entries()) vector.writeUInt32LE(word, index * 4);
    const temp = await mkdtemp(join(tmpdir(), "cortex-probe-replay-"));
    try {
        const imagePath = join(temp, "target.bin"), vectorPath = join(temp, "alu.bin");
        await writeFile(imagePath, image);
        await writeFile(vectorPath, vector);
        const result = spawnSync(emulator, [imagePath, vectorPath], { stdio: "inherit" });
        if (result.error) throw result.error;
        process.exitCode = result.status ?? 1;
    } finally {
        await rm(temp, { recursive: true, force: true });
    }
}