import assert from "node:assert/strict";
import { createHash } from "node:crypto";

const schemaVersion = 1;
const sha256Pattern = /^[0-9a-f]{64}$/i;

function sortedJson(value) {
    if (Array.isArray(value)) return value.map(sortedJson);
    if (value && typeof value === "object") {
        return Object.fromEntries(Object.keys(value).sort().map(key => [key, sortedJson(value[key])]));
    }
    return value;
}

export function canonicalSha256(value) {
    const encoded = JSON.stringify(sortedJson(value));
    assert.ok(encoded !== undefined, "Value is not JSON serializable");
    return createHash("sha256").update(encoded).digest("hex");
}

function validateSeries(series, source) {
    assert.equal(series.schemaVersion, schemaVersion, "Unsupported observation schema version");
    assert.equal(series.format, "cortex-probe-ordered-observations", "Unexpected observation format");
    assert.equal(series.source, source, `Expected ${source} observations`);
    assert.ok(typeof series.scenarioId === "string" && series.scenarioId.length > 0);
    assert.ok(typeof series.profile === "string" && series.profile.length > 0);
    assert.ok(series.provenance && typeof series.provenance === "object" && !Array.isArray(series.provenance));
    assert.match(series.provenance.targetImageSha256 ?? "", sha256Pattern, "Missing target image SHA-256");
    if (source === "model") assert.match(series.provenance.modelPin ?? "", /^[0-9a-f]{40}$/i, "Missing model source pin");
    assert.ok(series.timebase && typeof series.timebase.unit === "string" && series.timebase.unit.length > 0);
    assert.ok(Number.isSafeInteger(series.timebase.resolution) && series.timebase.resolution > 0);
    assert.ok(series.seedPlan && Array.isArray(series.seedPlan.training) && Array.isArray(series.seedPlan.heldOut));

    const trainingSeeds = new Set(series.seedPlan.training);
    const heldOutSeeds = new Set(series.seedPlan.heldOut);
    assert.equal(trainingSeeds.size, series.seedPlan.training.length, "Duplicate training seed");
    assert.equal(heldOutSeeds.size, series.seedPlan.heldOut.length, "Duplicate held-out seed");
    for (const seed of trainingSeeds) assert.ok(Number.isSafeInteger(seed) && seed >= 0, "Invalid training seed");
    for (const seed of heldOutSeeds) {
        assert.ok(Number.isSafeInteger(seed) && seed >= 0, "Invalid held-out seed");
        assert.ok(!trainingSeeds.has(seed), "Seed appears in both training and held-out sets");
    }

    assert.ok(Array.isArray(series.observations) && series.observations.length > 0);
    const sequences = new Set();
    let previousSequence = -1;
    for (const observation of series.observations) {
        assert.ok(Number.isSafeInteger(observation.sequence) && observation.sequence >= 0, "Invalid observation sequence");
        assert.ok(!sequences.has(observation.sequence), "Duplicate observation sequence");
        if (source === "physical") assert.ok(observation.sequence > previousSequence, "Physical observations are not ordered");
        previousSequence = observation.sequence;
        sequences.add(observation.sequence);
        assert.ok(Number.isSafeInteger(observation.seed) && observation.seed >= 0, "Invalid observation seed");
        assert.ok(typeof observation.id === "string" && observation.id.length > 0, "Missing observation id");
        if (observation.partition === "training") assert.ok(trainingSeeds.has(observation.seed), "Unplanned training seed");
        else if (observation.partition === "held-out") assert.ok(heldOutSeeds.has(observation.seed), "Unplanned held-out seed");
        else assert.fail("Invalid observation partition");

        if (source === "physical") {
            assert.ok(Object.hasOwn(observation, "expected"), "Physical observation has no expected value");
            assert.ok(observation.window && Number.isSafeInteger(observation.window.start) &&
                Number.isSafeInteger(observation.window.end) && observation.window.start <= observation.window.end,
            "Invalid physical timing window");
        } else {
            assert.ok(Object.hasOwn(observation, "actual"), "Model observation has no actual value");
            assert.ok(Number.isSafeInteger(observation.time), "Invalid model observation time");
        }
    }
}

const same = (left, right) => JSON.stringify(sortedJson(left)) === JSON.stringify(sortedJson(right));

function rowDifference(expected, actual) {
    const differences = [];
    for (const field of ["sequence", "id", "seed", "partition"]) {
        if (expected[field] !== actual[field]) differences.push({ field, expected: expected[field], actual: actual[field] });
    }
    if (!same(expected.expected, actual.actual)) {
        differences.push({ field: "value", expected: expected.expected, actual: actual.actual });
    }
    if (actual.time < expected.window.start || actual.time > expected.window.end) {
        differences.push({ field: "time", expectedWindow: expected.window, actual: actual.time });
    }
    return differences;
}

function emptyPartitionCounts() {
    return { expected: 0, observed: 0, matched: 0, divergent: 0, missing: 0, extra: 0 };
}

/** Compare immutable physical expectations with an ordered model replay. */
export function analyzeSramObservations(physical, model, inputSha256 = {}) {
    validateSeries(physical, "physical");
    validateSeries(model, "model");
    for (const field of ["scenarioId", "profile"]) assert.equal(model[field], physical[field], `${field} differs`);
    assert.deepEqual(model.timebase, physical.timebase, "Timebase differs");
    assert.deepEqual(model.seedPlan, physical.seedPlan, "Seed plan differs");
    assert.equal(model.provenance.targetImageSha256, physical.provenance.targetImageSha256, "Target image differs");

    const partitions = { training: emptyPartitionCounts(), "held-out": emptyPartitionCounts() };
    const outcomes = [];
    let firstDivergence = null;
    const count = Math.max(physical.observations.length, model.observations.length);
    for (let index = 0; index < count; ++index) {
        const expected = physical.observations[index];
        const actual = model.observations[index];
        const expectedCounts = expected && partitions[expected.partition];
        const actualCounts = actual && partitions[actual.partition];
        if (expected) ++expectedCounts.expected;
        if (actual) ++actualCounts.observed;

        let differences;
        if (!expected) {
            differences = [{ field: "observation", expected: null, actual }];
            ++actualCounts.extra;
        } else if (!actual) {
            differences = [{ field: "observation", expected, actual: null }];
            ++expectedCounts.missing;
        } else {
            differences = rowDifference(expected, actual);
            if (differences.length) ++expectedCounts.divergent;
            else ++expectedCounts.matched;
        }

        if (differences.length) {
            outcomes.push("mismatch");
            firstDivergence ??= { index, sequence: expected?.sequence ?? actual?.sequence, differences };
        } else outcomes.push("match");
    }

    const report = {
        schemaVersion,
        format: "cortex-probe-ordered-observation-summary",
        scenarioId: physical.scenarioId,
        profile: physical.profile,
        outcome: outcomes.every(outcome => outcome === "match") ? "match" : "mismatch",
        counts: {
            expected: physical.observations.length,
            observed: model.observations.length,
            matched: outcomes.filter(outcome => outcome === "match").length,
            divergent: outcomes.filter(outcome => outcome === "mismatch").length,
            training: partitions.training,
            heldOut: partitions["held-out"],
        },
        timebase: physical.timebase,
        firstDivergence,
        integrity: {
            physicalInputSha256: inputSha256.physical ?? canonicalSha256(physical),
            modelInputSha256: inputSha256.model ?? canonicalSha256(model),
            physicalObservationsSha256: canonicalSha256(physical.observations),
            modelObservationsSha256: canonicalSha256(model.observations),
        },
    };
    assert.match(report.integrity.physicalInputSha256, sha256Pattern);
    assert.match(report.integrity.modelInputSha256, sha256Pattern);
    report.integrity.summarySha256 = canonicalSha256(report);
    return report;
}