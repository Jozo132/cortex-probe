import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { assessLogicTrial, exercise, fixtureRequest, fixtureUrl, logicScenarios, parseFixture } from "../tools/logic-presets-campaign.mjs";

const fixture = JSON.parse(await readFile(fixtureUrl, "utf8"));
const scenarios = logicScenarios(fixture);
const cycleTicks = 256;
const stopped = { state: "stopped", captureOverruns: 0 };

test("fixture vectors fit the SRAM mailbox and select independent capture by direction", () => {
    assert.equal(scenarios.length, 26);
    for (const scenario of scenarios) {
        const plan = fixtureRequest(scenario, cycleTicks);
        assert.equal(plan.request.length, 512);
        assert.ok(plan.edges.length <= 64);
        assert.ok(plan.window < fixture.clockHz / 4);
        if (scenario.direction === "target-to-probe") {
            assert.ok(plan.request.readUInt32LE(64) >= 960000);
            assert.equal(plan.request.readUInt32LE(16), 0);
        }
    }
    const full = scenarios.filter(scenario => scenario.label === "half-bridge 5 leg(s)" && scenario.direction === "probe-to-target");
    assert.equal(full.length, 2);
    assert.equal(full[0].rising | full[0].falling, 0x3cf);
    assert.equal(full[0].rising, full[1].falling);
    assert.equal(full[1].rising, full[0].falling);
});

test("independent timer and polled evidence are checked separately", () => {
    const scenario = scenarios.find(scenario => scenario.label === "DIR/PWM 20/64" && scenario.direction === "probe-to-target");
    const plan = fixtureRequest(scenario, cycleTicks);
    const result = Buffer.from(plan.request);
    result.writeUInt32LE(plan.window, 448);
    const raw = [
        [0, 1], [-2, 0x8000], [20 * cycleTicks, 0], [20 * cycleTicks, 0xc000],
        [64 * cycleTicks, 1], [64 * cycleTicks, 0x8000], [84 * cycleTicks, 0], [84 * cycleTicks, 0xc000]
    ];
    result.writeUInt32LE(raw.length, 60);
    raw.forEach(([tick, tag], index) => {
        result.writeInt32LE(tick, 64 + index * 4);
        result.writeUInt16LE(tag, 320 + index * 2);
    });
    const target = parseFixture(result);
    assert.equal(target.timer[0].tick, -2);
    assert.equal(assessLogicTrial(scenario, plan, target, stopped, cycleTicks).verdict, "PASS");
    target.timer[0].tick = 490;
    target.maxPollCycles = 30;
    assert.equal(assessLogicTrial(scenario, plan, target, stopped, cycleTicks).verdict, "INCONCLUSIVE");
    target.timer.pop();
    assert.equal(assessLogicTrial(scenario, plan, target, stopped, cycleTicks).verdict, "FAIL");
});

test("playback starts and releases using SWD only outside the active motion lane", async () => {
    const scenario = scenarios.find(candidate => candidate.overlap);
    const calls = [];
    const resultAddress = 0x20003e00;
    const handle = 123;
    let armed = false;
    const probe = { halfBridge: {
        create: async config => { assert.equal(config.output, undefined); calls.push("create"); return { handle, tickUs: 32 }; },
        arm: async () => { armed = true; calls.push("arm"); },
        read: async () => { calls.push("read"); return { ...stopped, state: armed ? "running" : "stopped", legs: [{ overlaps: 1 }] }; },
        stop: async () => { armed = false; calls.push("stop"); },
        unlink: async () => { assert.ok(!armed); calls.push("unlink"); }
    } };
    const trial = await exercise({ addresses: { resultAddress } }, fixture, scenario, probe, async options => {
        assert.ok(options.resetObserverAfterAgent);
        const result = Buffer.from(options.request);
        result.writeUInt32LE(result.readUInt32LE(28), 60);
        await options.afterAgentStart({
            read32: async address => { assert.equal(address, resultAddress + 32); assert.ok(!armed); return 1; },
            write32: async (address, value) => { assert.equal(address, resultAddress + 36); assert.ok(!armed); calls.push(`go:${value}`); }
        });
        return { result, cleanup: "mocked restoration" };
    });
    assert.deepEqual(calls, ["create", "go:1", "arm", "read", "stop", "read", "unlink", "go:2"]);
    assert.equal(trial.verdict, "PASS");
    assert.deepEqual(trial.independent, []);
});