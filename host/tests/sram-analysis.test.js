import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { analyzeSramObservations, canonicalSha256 } from "../src/sram-analysis.js";

function series(source = "physical") {
    const common = {
        schemaVersion: 1,
        format: "cortex-probe-ordered-observations",
        source,
        scenarioId: "sram-agent-v1",
        profile: "blackpill-bluepill-profile-a",
        provenance: { targetImageSha256: "a".repeat(64), ...(source === "model" ? { modelPin: "f7fc91cb4f0b488256982b34b24c8a6e1d3522a6" } : {}) },
        timebase: { unit: "ticks", resolution: 2 },
        seedPlan: { training: [11], heldOut: [97] },
    };
    if (source === "physical") return { ...common, observations: [
        { sequence: 0, id: "write-read", seed: 11, partition: "training", expected: [0, 0xffffffff], window: { start: 10, end: 14 } },
        { sequence: 1, id: "write-read", seed: 97, partition: "held-out", expected: [0x55555555], window: { start: 20, end: 24 } },
    ] };
    return { ...common, observations: [
        { sequence: 0, id: "write-read", seed: 11, partition: "training", actual: [0, 0xffffffff], time: 12 },
        { sequence: 1, id: "write-read", seed: 97, partition: "held-out", actual: [0x55555555], time: 24 },
    ] };
}

test("ordered SRAM observations retain physical expectations, timing windows and held-out counts", () => {
    const physical = series();
    const before = structuredClone(physical);
    const report = analyzeSramObservations(physical, series("model"));
    assert.deepEqual(physical, before);
    assert.equal(report.outcome, "match");
    assert.deepEqual(report.counts.training, { expected: 1, observed: 1, matched: 1, divergent: 0, missing: 0, extra: 0 });
    assert.deepEqual(report.counts.heldOut, { expected: 1, observed: 1, matched: 1, divergent: 0, missing: 0, extra: 0 });
    assert.equal(report.firstDivergence, null);
    const { summarySha256 } = report.integrity;
    const body = structuredClone(report);
    delete body.integrity.summarySha256;
    assert.equal(summarySha256, canonicalSha256(body));
});

test("the comparator reports the first ordered value or timing divergence", () => {
    const actual = series("model");
    actual.observations[0].actual = [0, 7];
    actual.observations[1].time = 26;
    const report = analyzeSramObservations(series(), actual);
    assert.equal(report.outcome, "mismatch");
    assert.equal(report.firstDivergence.index, 0);
    assert.deepEqual(report.firstDivergence.differences, [{ field: "value", expected: [0, 0xffffffff], actual: [0, 7] }]);

    const timing = series("model");
    timing.observations[0].time = 16;
    const timingReport = analyzeSramObservations(series(), timing);
    assert.deepEqual(timingReport.firstDivergence.differences, [
        { field: "time", expectedWindow: { start: 10, end: 14 }, actual: 16 },
    ]);
});

test("seed, target image, order and malformed timing metadata cannot be silently compared", () => {
    const expected = series();
    const actual = series("model");
    actual.observations[1].seed = 11;
    assert.throws(() => analyzeSramObservations(expected, actual), /Unplanned held-out seed/);
    actual.observations[1].seed = 97;
    actual.provenance.targetImageSha256 = "b".repeat(64);
    assert.throws(() => analyzeSramObservations(expected, actual), /Target image differs/);
    actual.provenance.targetImageSha256 = expected.provenance.targetImageSha256;
    actual.observations.reverse();
    assert.equal(analyzeSramObservations(expected, actual).firstDivergence.differences[0].field, "sequence");
    expected.observations[0].window.end = 9;
    assert.throws(() => analyzeSramObservations(expected, series("model")), /Invalid physical timing window/);
});

test("seed partition changes are reported against both declared partitions", () => {
    const actual = series("model");
    actual.observations[0].seed = 97;
    actual.observations[0].partition = "held-out";
    const report = analyzeSramObservations(series(), actual);
    assert.equal(report.counts.training.observed, 0);
    assert.equal(report.counts.training.divergent, 1);
    assert.equal(report.counts.heldOut.observed, 2);
    assert.equal(report.counts.heldOut.matched, 1);
    assert.deepEqual(report.firstDivergence.differences.slice(0, 2).map(({ field }) => field), ["seed", "partition"]);
});

test("CLI writes checksummed mismatch evidence without overwriting physical inputs", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cortex-probe-sram-analysis-"));
    try {
        const physicalPath = join(directory, "physical.json");
        const modelPath = join(directory, "model.json");
        const reportPath = join(directory, "summary.json");
        const originalPhysical = `${JSON.stringify(series())}\n`;
        await writeFile(physicalPath, originalPhysical);
        const model = series("model");
        model.observations[1].actual = [0];
        await writeFile(modelPath, `${JSON.stringify(model)}\n`);
        const result = spawnSync(process.execPath, [new URL("../cli/analyze-sram-observations.js", import.meta.url).pathname,
            physicalPath, modelPath, reportPath], { encoding: "utf8" });
        assert.equal(result.status, 1, result.stderr);
        const report = JSON.parse(await readFile(reportPath, "utf8"));
        assert.equal(report.firstDivergence.sequence, 1);
        assert.equal(report.counts.heldOut.divergent, 1);
        assert.equal(await readFile(physicalPath, "utf8"), originalPhysical);
        assert.match(report.integrity.summarySha256, /^[0-9a-f]{64}$/);
        assert.equal(spawnSync(process.execPath, [new URL("../cli/analyze-sram-observations.js", import.meta.url).pathname,
            physicalPath, modelPath, reportPath], { encoding: "utf8" }).status, 1);
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});