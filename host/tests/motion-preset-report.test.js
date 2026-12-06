import assert from "node:assert/strict";
import test from "node:test";
import { summarizeTrial } from "../tools/motion-preset-example.mjs";

test("motion report rejects a wrong reversal even when the final count agrees", () => {
    const result = Buffer.alloc(512);
    result.writeUInt32LE(0x4d4f544e, 0);
    result.writeUInt32LE(8000000, 20);
    result.writeUInt32LE(3, 24);
    result.writeUInt32LE(12, 28);
    [4, 0, 4, 4, 0, 4, 1100, 1000, 1200].forEach((value, index) => result.writeInt32LE(value, 48 + 4 * index));
    const probe = { state: "running", steps: 3, position: 1, overruns: 0, captureOverruns: 0, queueOverruns: 0,
        setupViolations: 0, holdViolations: 0 };
    const valid = summarizeTrial(result, probe, 300);
    assert.equal(valid.pass, true);
    assert.equal(valid.resolutionNs, 125);
    assert.equal(valid.sampleCount, 3);
    assert.equal(valid.latencyUs.peakToPeakJitter, 25);
    result.writeInt32LE(-1, 64);
    const wrongReversal = summarizeTrial(result, probe, 300);
    assert.equal(wrongReversal.pass, false);
    assert.equal(wrongReversal.checkpoints[1].error, -1);
    assert.equal(wrongReversal.checkpoints[2].error, 0);
    assert.equal(wrongReversal.latencyUs, null);
});