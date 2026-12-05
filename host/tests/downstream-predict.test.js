import assert from "node:assert/strict";
import test from "node:test";
import { classifyDeadlineVerdict, dmaTimingMargin, scorePrediction } from "../src/downstream-predict.js";

test("deadline classifier preserves uncertainty when deadline falls inside calibrated spread", () => {
    const margin = dmaTimingMargin(430);
    assert.equal(margin, 26);
    assert.equal(classifyDeadlineVerdict(430, 1000, true).verdict, "pass");
    assert.equal(classifyDeadlineVerdict(1620, 1000, true).verdict, "fail");
    const borderline = classifyDeadlineVerdict(1000, 1015, true);
    assert.equal(borderline.verdict, "uncertain");
    assert.equal(borderline.confident, false);
    assert.deepEqual(borderline.interval, [974, 1026]);
    assert.equal(classifyDeadlineVerdict(430, 1000, false).verdict, "fail");
});

test("scorePrediction compares verdicts and timing intervals faithfully", () => {
    const pred = {
        scenarios: {
            "usart1-remap-rx": {
                baseline: { verdict: "fail", decoded: {} },
                candidate: { verdict: "pass", decoded: {} }
            },
            "dma-deadline-width": {
                baseline: { verdict: "fail", timingInterval: [1580, 1660], decoded: { elapsedCycles: 1620 } },
                candidate: { verdict: "pass", timingInterval: [404, 456], decoded: { elapsedCycles: 430 } }
            }
        }
    };
    const obs = {
        scenarios: {
            "usart1-remap-rx": {
                baseline: { verdict: "fail", decoded: {} },
                candidate: { verdict: "pass", decoded: {} }
            },
            "dma-deadline-width": {
                baseline: { verdict: "fail", decoded: { elapsedCycles: 1630 } },
                candidate: { verdict: "pass", decoded: { elapsedCycles: 432 } }
            }
        }
    };
    const score = scorePrediction(pred, obs);
    assert.equal(score.allMatched, true);
    assert.equal(score.rows[2].timingErrorCycles, -10);
    assert.equal(score.rows[3].withinInterval, true);
});
