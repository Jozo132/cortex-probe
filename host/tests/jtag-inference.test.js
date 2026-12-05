import assert from "node:assert/strict";
import test from "node:test";
import { packBits, sha256 } from "../src/jtag-discovery.js";
import { attachFixture, inferFixture, planFixture, scoreFixture } from "../src/jtag-inference.js";

const channels = ["A", "B", "C", "D", "NC"];

function fixture(chainStatus = "enumerated") {
    function frame(levels, heldOut = true) {
        levels = { ...levels, NC: null };
        const { A, B, C, D } = levels;
        const bytes = packBits([0, B, A, C, D, D, heldOut ? C ^ 1 : C, 0]);
        return { levels, captureHex: bytes.toString("hex"), sha256: sha256(bytes) };
    }
    const training = planFixture(channels, 19), validation = planFixture(channels, 781);
    assert.notDeepEqual(training.order, validation.order);
    return { schemaVersion: 1, chainStatus, levelSource: "Independent authored fixture logic", channels, scanBits: 8,
        leadingBypassBits: 1, trailingBypassBits: 1,
        training: { ...training, frames: training.levels.map(levels => frame(levels, false)) },
        validation: { ...validation, frames: validation.levels.map(levels => frame(levels)) },
        transitions: Object.fromEntries(channels.map(channel => [channel,
            [0, 1, 0].map(level => frame({ A: 0, B: 0, C: 0, D: 0, [channel]: level }))])) };
}

test("held-out vectors resolve a training coincidence without collapsing duplicate pads or swaps", () => {
    const result = inferFixture(fixture());
    assert.deepEqual(result.mappings.map(({ channel, status, scanBit, packagePin }) => [channel, status, scanBit, packagePin]),
        [["A", "inferred", 2, null], ["B", "inferred", 1, null], ["C", "inferred", 3, null],
            ["D", "ambiguous", null, null], ["NC", "unobserved", null, null]]);
    assert.deepEqual(result.mappings[2].candidates, [3, 6]);
    assert.deepEqual(result.mappings[3].confirmed, [4, 5]);
    const reference = { schemaVersion: 1, source: "Independently authored reference", channels: {
        A: { scanBit: 1, packagePin: 11 }, B: { scanBit: 2, packagePin: 12 }, C: { scanBit: 3, packagePin: 13 },
        D: { scanBit: 4, packagePin: 14 }
    } };
    assert.deepEqual(scoreFixture(result, reference).counts, { correct: 1, incorrect: 2, ambiguous: 1, unobserved: 1 });
});

test("ambiguous chain never promotes a cell to a mapping; damaged captures are refused", () => {
    const input = fixture("ambiguous");
    const result = inferFixture(input);
    assert.deepEqual(result.mappings.map(mapping => mapping.status), ["ambiguous", "ambiguous", "ambiguous", "ambiguous", "unobserved"]);
    assert.deepEqual(result.mappings[0].confirmed, [2]);
    input.validation.frames[0].captureHex = "ff";
    assert.throws(() => inferFixture(input), /Capture SHA-256 mismatch/);
});

test("runtime profile accepts only mapping evidence from its measured SAMPLE geometry", () => {
    const runtime = { schemaVersion: 1, kind: "jtag-runtime-profile", chain: { status: "enumerated" },
        sample: { data: { measuredBits: 8 }, leadingBypassBits: 1, bypassBits: 2 } };
    const runtimeHash = "a".repeat(64), mapHash = "b".repeat(64);
    const map = { ...inferFixture(fixture()), runtimeProfileSha256: runtimeHash };
    const attached = attachFixture(runtime, map, runtimeHash, mapHash);
    assert.deepEqual(attached.mappings, map.mappings);
    assert.equal(attached.mappingEvidence.mapSha256, mapHash);
    assert.throws(() => attachFixture(runtime, map, mapHash, mapHash), /different runtime/);
    assert.throws(() => attachFixture(runtime, { ...map, scanBits: 9 }, runtimeHash, mapHash));
});