import assert from "node:assert/strict";
import test from "node:test";
import { loadProfileAMatrix, summarizeMatrix } from "../src/gpio-af-matrix.js";
import { assessMatrixResults, executeMatrix, matrixPollDelay, planMatrix } from "../src/matrix-suite.js";
import { crc32 } from "../src/wire.js";

test("Profile A GPIO/AF matrix validates against board descriptor and accounts for all 16 HIL lines", async () => {
    const matrix = await loadProfileAMatrix();
    assert.equal(matrix.hilLines.length, 16);
    assert.ok(matrix.routes.length >= 40);
    const covered = new Set(matrix.routes.flatMap(r => r.channels));
    for (let i = 0; i < 16; ++i) assert.ok(covered.has(`D${i}`), `Missing D${i} in matrix`);
    const summary = summarizeMatrix(matrix);
    assert.equal(summary.totalRoutes, matrix.routes.length);
    assert.ok(summary.byPriorStatus["newly-testable"] >= 20);
    assert.equal(summary.byOutcome.blocked, summary.byPriorStatus.blocked);
});

test("matrix comparisons preserve uncertainty and never infer timing calibration", () => {
    assert.equal(assessMatrixResults({ value: { min: 10, max: 20, uncertainty: null } }, { value: 15 }).outcome, "inconclusive");
    assert.equal(assessMatrixResults({ value: { min: 10, max: 20, uncertainty: 2 } }, { value: 11 }).outcome, "inconclusive");
    assert.equal(assessMatrixResults({ value: { min: 10, max: 20, uncertainty: 2 } }, { value: 15 }).outcome, "pass");
    assert.equal(assessMatrixResults({ value: { min: 10, max: 20, uncertainty: 2 } }, { value: 5 }).outcome, "fail");
    assert.equal(assessMatrixResults({}, { value: 15 }).outcome, "observed");
});

test("matrix polling adapts only to short sampled captures", () => {
    assert.equal(matrixPollDelay({ hz: 1000000, samples: 64 }, 1), 1);
    assert.equal(matrixPollDelay({ hz: 100000, samples: 128 }, 1), 1);
    assert.equal(matrixPollDelay({ hz: 100000, samples: 2048 }, 1), 5);
    assert.equal(matrixPollDelay({ hz: 1000000, samples: 1 }, 2), 5);
});

test("matrix reports unsupported modules without opening a lease or loading a package", async () => {
    const calls = [];
    const plan = planMatrix({ version: 1, fixtureId: "a2", seed: 1, iterations: 1,
        pins: [{ id: "D11", channel: 11, packagePin: 19, access: "observe" }], selectedPins: ["D11"],
        features: [{ id: "tim3", peripheral: "TIM3", module: "counter", bindings: { input: "D11" },
            capture: { hz: 10000, samples: 4 } }] });
    const probe = { macros: { capabilitiesV3: async () => { calls.push("capabilities"); throw Object.assign(new Error("unsupported"), { status: 3 }); } } };
    const report = await executeMatrix(probe, plan, () => { throw new Error("must not load"); });
    assert.equal(report.cases[0].outcome, "unsupported");
    assert.deepEqual(calls, ["capabilities"]);
    assert.equal(report.timing[0].executed, 0);
});

test("matrix executes passive modules and releases the slot and lease", async () => {
    const header = 64 + 20 + 28 + 28;
    const bytes = Buffer.alloc(header + 2);
    bytes.write("MAC3"); bytes.writeUInt16LE(3, 4); bytes.writeUInt16LE(1, 6);
    bytes.writeUInt32LE(0x20010000, 8); bytes.writeUInt32LE(1, 12); bytes.write("counter", 16);
    bytes.writeUInt32LE(2, 32); bytes.writeUInt32LE(crc32(bytes.subarray(header)), 48);
    bytes[52] = 1; bytes[53] = 1; bytes[54] = 1; bytes.writeUInt32LE(4, 56); bytes.writeUInt32LE(header, 60);
    bytes.write("input", 64); bytes.writeUInt32LE(1, 80);
    bytes.write("weight", 84); bytes.writeUInt32LE(1, 100); bytes.writeUInt32LE(10, 108);
    bytes.write("count", 112); bytes.writeUInt32LE(1, 128); bytes.writeUInt32LE(100, 136);
    const plan = planMatrix({ version: 1, fixtureId: "a2", seed: 1, iterations: 2,
        pins: [{ id: "D11", channel: 11, packagePin: 19, access: "observe" }], selectedPins: ["D11"],
        features: [{ id: "tim3", peripheral: "TIM3", module: "counter", bindings: { input: "D11" },
            parameters: { weight: { min: 1, max: 2 } }, checks: { count: { equals: 4 } }, capture: { hz: 10000, samples: 4 } }] });
    const calls = [], pads = Array(16).fill(0);
    pads[11] = 19;
    let description;
    const probe = {
        system: { getPinout: async () => ({ name: "a2", pads }) },
        safety: { observe: async () => calls.push("observe"), keepalive: async () => calls.push("keepalive"), release: async () => calls.push("release") },
        macros: { capabilitiesV3: async () => ({ services: 1, loadAddress: 0x20010000 }), inspect: async () => ({ module: null }),
            load: async () => { calls.push("load"); description = (await import("../src/macro-v3.js")).parseMacroV3(bytes); },
            describeV3: async () => description, startV3: async () => { calls.push("start"); return 1; },
            poll: async () => ({ state: "done", samplesProcessed: 4 }), resultsV3: async () => ({ count: 4 }),
            stop: async () => calls.push("stop"), unload: async () => calls.push("unload") }
    };
    const report = await executeMatrix(probe, plan, async () => bytes);
    assert.deepEqual(report.cases.map(item => item.outcome), ["pass", "pass"]);
    assert.equal(report.timing[0].executed, 2);
    assert.equal(report.timing[0].polls, 2);
    assert.deepEqual(calls, ["observe", "keepalive", "load", "start", "keepalive", "start", "unload", "release"]);
    assert.equal(report.cases[0].captureInfo.measuredUncertaintyUs, null);
    probe.macros.capabilitiesV3 = async () => ({ services: 0, loadAddress: 0x20010000 });
    const unsupported = await executeMatrix(probe, plan, async () => bytes);
    assert.deepEqual(unsupported.cases.map(item => item.outcome), ["unsupported", "unsupported"]);
    probe.macros.capabilitiesV3 = async () => ({ services: 1, loadAddress: 0x20010000 });
    probe.macros.poll = async () => ({ state: "overflow", samplesProcessed: 2 });
    const overflow = await executeMatrix(probe, plan, async () => bytes);
    assert.ok(overflow.cases.every(item => item.outcome === "inconclusive" && item.status.state === "overflow" && item.values === null));
    pads[11] = 42;
    await assert.rejects(executeMatrix(probe, plan, async () => bytes), /pinout/);
    pads[11] = 19;
    probe.macros.inspect = async () => ({ module: { name: "occupied" } });
    await assert.rejects(executeMatrix(probe, plan, async () => bytes), /already occupied/);
    probe.macros.inspect = async () => ({ module: null });
    probe.macros.poll = async () => { throw new Error("poll failed"); };
    probe.macros.unload = async () => { throw new Error("unload failed"); };
    await assert.rejects(executeMatrix(probe, plan, async () => bytes), error => error instanceof AggregateError &&
        error.errors.some(item => item.message === "poll failed") && error.errors.some(item => item.message === "unload failed"));
    assert.deepEqual(calls.slice(-2), ["stop", "release"]);
});

test("dynamic matrix respects selected and measurement-only pins and seeded parameter limits", () => {
    const config = { version: 1, fixtureId: "a2", seed: 42, iterations: 5,
        pins: [{ id: "D11", channel: 11, packagePin: 19, access: "observe" }, { id: "D0", channel: 0, packagePin: 10, access: "reconfigure" }],
        selectedPins: ["D11"], features: [{ id: "tim3-ch4", peripheral: "TIM3", module: "counter",
            bindings: { input: "D11" }, capture: { hz: 100000, samples: 100 }, parameters: { threshold: { min: 2, max: 10, step: 2 } } },
        { id: "unsafe", peripheral: "GPIO", module: "counter", bindings: { input: "D11" }, changesPins: ["D11"],
            capture: { hz: 100000, samples: 100 } }] };
    const plan = planMatrix(config);
    assert.deepEqual(plan, planMatrix(config));
    assert.deepEqual(plan.cases.slice(0, 2).map(item => item.parameters.threshold), [2, 10]);
    assert.ok(plan.cases.slice(0, 5).every(item => item.blocked === null && item.parameters.threshold % 2 === 0 &&
        item.parameters.threshold >= 2 && item.parameters.threshold <= 10));
    assert.ok(plan.cases.slice(5).every(item => item.blocked?.includes("not permitted")));
    assert.throws(() => planMatrix({ ...config, selectedPins: ["missing"] }), /selected pins/);
    assert.throws(() => planMatrix({ ...config, features: [{ ...config.features[0], parameters: { threshold: { min: 2, max: 9, step: 2 } } }] }), /range/);
});

test("matrix planning remains deterministic at the maximum case budget", () => {
    const config = { version: 1, fixtureId: "stress", seed: 2917185653, iterations: 4096,
        pins: [{ id: "D11", channel: 11, packagePin: 19, access: "observe" }], selectedPins: ["D11"],
        features: Array.from({ length: 4 }, (_, index) => ({ id: `feature-${index}`, peripheral: "GPIO",
            module: "counter", bindings: { input: "D11" }, parameters: { weight: { min: 0, max: 100 } },
            capture: { hz: { values: [10000, 1000000] }, samples: { min: 1, max: 64 } } })) };
    const first = planMatrix(config), second = planMatrix(config);
    assert.equal(first.cases.length, 16384);
    assert.deepEqual(first, second);
    assert.ok(first.cases.every(item => !item.blocked && item.parameters.weight >= 0 && item.parameters.weight <= 100 &&
        item.capture.samples >= 1 && item.capture.samples <= 64));
    assert.throws(() => planMatrix({ ...config, features: [...config.features, config.features[0]] }), /feature count/);
});
