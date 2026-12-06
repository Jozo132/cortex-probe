import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createCampaignProgress } from "../src/campaign-progress.js";
import { campaign, summarizeTrial } from "../tools/motion-preset-example.mjs";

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

test("delayed motion trial reports progress and repeat totals without changing evidence or postflight calls", async context => {
    const directory = await mkdtemp(join(tmpdir(), "motion-progress-"));
    context.after(() => rm(directory, { recursive: true, force: true }));
    const output = join(directory, "report.json");
    const fixture = { seeds: { first: 42, second: 7 }, periodsUs: [100, 80, 50] };
    const lines = [], trials = [], calls = [];
    let now = 0;
    const progress = createCampaignProgress({ now: () => now, write: line => lines.push(line) });
    const pins = {};
    const probe = {
        system: { info: async () => { calls.push("info"); return { profile: "simulated" }; } },
        gpio: { status: async pin => { calls.push(pin); return pins; } }
    };
    try {
        progress.plan(6);
        await campaign({ progress, serial: "probe", expectedUid: "uid", expectedAgentSha256: "fixture", observerSha256: "observer" },
            fixture, probe, output, async (_options, _fixture, seed, period) => {
                if (!trials.length) {
                    progress.phase("uploading and verifying fixture");
                    now = 16000;
                    progress.heartbeat();
                    progress.response();
                    now = 17000;
                }
                const measurement = { seed, rateHz: 1e6 / period, pass: period === 100, status: period === 100 ? "ok" : "fault" };
                trials.push(measurement);
                return measurement;
            });
    } finally { progress.close(); }
    assert.equal(trials.length, 28);
    assert.match(lines.join(""), /Trial 1\/6 seed 42, 10.000 ksteps\/s \| uploading.*no confirmed device response yet/);
    assert.match(lines.join(""), /Trials 4\/28 \| repeat sweep \| plan updated/);
    assert.match(lines.join(""), /Trial 28\/28 complete \| seed 7, 20.000 ksteps\/s \| FAIL \(fault\) \| elapsed /);
    assert.deepEqual(calls, ["info", ...Array.from({ length: 16 }, (_, pin) => pin)]);
    assert.deepEqual(JSON.parse(await readFile(output, "utf8")), {
        experimental: true, serial: "probe", uid: "uid", fixtureSha256: "fixture", observerSha256: "observer", fixture,
        highestPassingHz: 10000, lowestObservedFailingHz: 12500, trials,
        finalState: { info: { profile: "simulated" }, pins: Array(16).fill(pins), passive: true }, error: null
    });
});