import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { centerSequence } from "../src/center-sequence.js";
import { carrierCapturePlan, carrierReference, classifyCarrier, encodeCarrier, fixtureCarrier, fixtureFrames,
    stm32DeadTicks, synchronousEdges } from "../tools/carrier-reference.mjs";

test("center sequence merges cross-frame intervals, preserves odd widths, and suppresses short pulses", () => {
    const leg = [{ high: 0, low: 1 }];
    assert.deepEqual(centerSequence(leg, 20, [[0], [20], [20], [0]], 3, 1), { mask: 3, events: [
        { value: 2, dwellTicks: 20 }, { value: 0, dwellTicks: 3 }, { value: 1, dwellTicks: 37 },
        { value: 0, dwellTicks: 3 }, { value: 2, dwellTicks: 17 }
    ] });
    assert.deepEqual(centerSequence(leg, 20, [[5]], 3, 1).events.map(event => event.dwellTicks), [7, 3, 2, 3, 5]);
    for (const width of [1, 2, 3]) assert.ok(centerSequence(leg, 20, [[width]], 3, 1).events.every(event => !(event.value & 1)));
    assert.deepEqual(centerSequence(leg, 20, [[1]], 0, 1).events, [
        { value: 2, dwellTicks: 9 }, { value: 1, dwellTicks: 1 }, { value: 2, dwellTicks: 10 }
    ]);
    assert.deepEqual(centerSequence(leg, 20, [[19]], 0, 1).events, [
        { value: 1, dwellTicks: 19 }, { value: 2, dwellTicks: 1 }
    ]);
    assert.throws(() => centerSequence(leg, 20, [[19]], 3, 2), /minimum/);
});

test("TIM1 fixture encodes the exact timer period and dead time for all requested rates", () => {
    for (const [rate, top] of [[1000, 4000], [5000, 800], [10000, 400], [15000, 267], [20000, 200]]) {
        const config = fixtureCarrier(8000000, rate, "center", 4);
        assert.equal(config.top, top);
        assert.equal(config.actualHz, 8000000 / (2 * top));
        assert.equal(config.deadTicks, 4);
        for (const seed of [42, 2917185653]) {
            const frames = fixtureFrames(config, seed);
            assert.equal(frames.length, 29);
            assert.deepEqual(frames[2], [frames[0][2], frames[0][0], frames[0][1]]);
            assert.deepEqual(frames[28], frames[4]);
            assert.equal(frames[4][1], frames[20][0]);
            assert.equal(frames[4][2], frames[12][0]);
            const request = encodeCarrier(config, frames);
            assert.equal(request.length, 512);
            assert.equal(request.readUInt32LE(8), top);
            assert.equal(request.readUInt16LE(40 + 2 * 6 + 4), frames[2][2]);
        }
    }
    assert.deepEqual([0, 127, 128, 191, 192, 223, 224, 255].map(stm32DeadTicks), [0, 127, 128, 254, 256, 504, 512, 1008]);
    assert.equal(fixtureCarrier(8000000, 20000, "edge", 4).top, 399);
});

test("carrier tail capture keeps the frozen rate and trigger and reserves samples within DMA capacity", async () => {
    const { extendCarrierCapture } = await import("../tools/carrier-reference.mjs");
    const frozen = { hz: 2802811, count: 7848, mask: 0x8780, width: 16, mode: 1, pin: 8 };
    assert.deepEqual(extendCarrierCapture(frozen, 4096, 128), { ...frozen, count: 7976 });
    assert.equal(frozen.count, 7848);
    assert.throws(() => extendCarrierCapture(frozen, 4096, 345), /capacity/);
});

test("carrier clock diagnostic uses another line's rising edges without fitting trigger phase", async () => {
    const { carrierClockDiagnostic } = await import("../tools/carrier-reference.mjs");
    const reference = { pin: 10, expected: [[200, true], [300, false], [10200, true]],
        observed: [[222, true], [322, false], [10262, true]] };
    const corrected = { pin: 8, expected: [[3095, true, 8]], observed: [[3106, true]] };
    const edgeControl = { pin: 9, expected: [[104, false, 0]], observed: [[124, false]] };
    const result = carrierClockDiagnostic([reference, corrected, edgeControl], 4000000, 10);
    assert.equal(result.scale, 1.004);
    assert.equal(result.firstResidual.pin, 9);
    assert.equal(result.firstResidual.frame, 0);
    assert.equal(result.scaleSampleBound, 0.0002);
});

test("relative timing preserves trigger phase and includes drifted edges outside the nominal cutoff", async () => {
    const { compareCarrierTiming } = await import("../tools/carrier-reference.mjs");
    const vector = { capture: { count: 5600, mask: 0x500 }, uncertainty: 10, frames: Array(29),
        expectedLines: [{ pin: 10, edges: [[200, true], [300, false], [10200, true]] },
            { pin: 8, edges: [[11150, true]] }] };
    const compare = (first, last, tail, end = 5728) => compareCarrierTiming(vector, [
        { length: first, value: 0 }, { length: 151 - first, value: 1024 }, { length: last - 151, value: 0 },
        { length: tail - last, value: 1024 }, ...(end > tail ? [{ length: end - tail, value: 1280 }] : [])
    ], end, 4000000);
    assert.equal(compare(100, 5120, 5597).verdict, "pass");
    assert.equal(compare(100, 5120, 5597, 5597).verdict, "inconclusive");
    assert.equal(compare(100, 5120, 5588).verdict, "fail");
    assert.equal(compare(100, 5120, 5593).verdict, "inconclusive");
});

test("extended carrier capture observes late tail edges without relaxing timing bounds", async () => {
    const { compareCarrierTiming } = await import("../tools/carrier-reference.mjs");
    const vector = { capture: { count: 4000, mask: 0x100 }, uncertainty: 6.8,
        frames: Array(5), rate: 20000,
        expectedLines: [{ pin: 8, edges: [[1592, false], [1600, true]] }] };
    const timing = compareCarrierTiming(vector, [
        { length: 4040, value: 0x100 }, { length: 20, value: 0 }, { length: 68, value: 0x100 }
    ], 4128, 20000000);
    assert.equal(timing.verdict, "fail");
    assert.equal(timing.firstIssue.reason, undefined);
    assert.equal(timing.checkedEdges, 1);
    assert.equal(timing.firstIssue.pin, 8);
    assert.equal(timing.firstIssue.expected[0], 1592);
    assert.equal(timing.firstIssue.observed[0], 1616);
    assert.ok(timing.firstIssue.residual > timing.firstIssue.bound + vector.uncertainty);
});

test("five-line capture plan admits a fast window and rejects a sweep that exceeds the DMA buffer", async () => {
    const fixture = JSON.parse(await readFile(new URL("../../targets/stm32f103c8/sram-agent/carrier-fixture.json", import.meta.url)));
    const plan = carrierCapturePlan(fixture, 4096, { hz: 4000000, durationUs: 300 });
    assert.deepEqual(plan, { hz: 4000000, count: 1202, width: 16, mask: 0x8780, mode: 1, pin: 8 });
    assert.throws(() => carrierCapturePlan(fixture, 4096, { hz: 4000000, durationUs: 29000 }), /8192/);
    assert.deepEqual(synchronousEdges([{ length: 3, value: 0 }, { length: 5, value: 0x300 },
        { length: 7, value: 0x8000 }], 15, plan.mask), [
        { index: 3, changed: 0x300, levels: 0x300 }, { index: 8, changed: 0x8300, levels: 0x8000 }
    ]);
    assert.throws(() => synchronousEdges([{ length: 3, value: 0 }], 4, plan.mask), /Incomplete/);
});

test("reference distinguishes odd widths, wraparound and suppression without claiming fixed-duty alignment", () => {
    assert.deepEqual(carrierReference(20, 9, 2), { width: 8, high: [[8, 14]], low: [[16, 20], [0, 6]] });
    assert.deepEqual(carrierReference(20, 12, 5), { width: 12, high: [[9, 16]], low: [[1, 4]] });
    assert.deepEqual(carrierReference(20, 2, 2), { width: 2, high: [], low: [[13, 20], [0, 9]] });
    assert.deepEqual(carrierReference(20, 0, 2), { width: 0, high: [], low: [[0, 20]] });
    assert.deepEqual(carrierReference(20, 20, 2), { width: 20, high: [[0, 20]], low: [] });
    assert.equal(classifyCarrier([{ rise: 6, fall: 14 }, { rise: 26, fall: 34 }], { period: 20 }), "indeterminate");
    assert.equal(classifyCarrier([{ rise: 6, fall: 14 }, { rise: 24, fall: 36 }], { period: 20 }), "center");
    assert.equal(classifyCarrier([{ rise: 6, fall: 14 }, { rise: 26, fall: 38 }], { period: 20 }), "edge");
    assert.equal(classifyCarrier([{ rise: 6, fall: 14 }, { rise: 24, fall: 36 }], { period: 20, epoch: 0 }), "center");
    assert.equal(classifyCarrier([{ rise: 0, fall: 8 }, { rise: 20, fall: 32 }], { period: 20, epoch: 0 }), "edge");
});