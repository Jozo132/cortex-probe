import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { CortexProbe } from "../src/index.js";
import { createCampaignProgress } from "../src/campaign-progress.js";
import { runSramAgent } from "../src/stm32-sram-runner.js";
import { SwdMemory } from "../src/swd.js";
import { agentAddresses } from "./motion-preset-example.mjs";

export const fixtureUrl = new URL("../../targets/stm32f103c8/sram-agent/logic-fixture.json", import.meta.url);
const capacity = 64;
const bit = pin => 1 << pin;
const flags = { timer: 0x8000, falling: 0x4000 };
const armDurationUs = 300000, playbackLeadMs = 120;

export function logicScenarios(fixture) {
    const scenarios = [];
    const periodTicks = fixture.periodTicks;
    for (const [seedName, seed] of Object.entries(fixture.seeds)) {
        for (const direction of ["target-to-probe", "probe-to-target"]) {
            for (const width of [0, 12 + (seed % 17), periodTicks]) {
                const bindings = fixture.dirPwm.bindings;
                const config = { bindings, pwmActiveHigh: seedName === "fixed", directionActiveHigh: seedName !== "fixed" };
                const pwm = bit(bindings.pwm), dir = bit(bindings.direction);
                const inactive = (config.pwmActiveHigh ? 0 : pwm) | (config.directionActiveHigh ? 0 : dir);
                const output = { periodTicks, activeTicks: width, direction: true };
                const levelsAt = tick => inactive ^ (tick % periodTicks < width ? pwm : 0) ^
                    (direction === "probe-to-target" || width === 0 || width === periodTicks || tick < periodTicks + 5 ? dir : 0);
                scenarios.push({ preset: "dirPwm", label: `DIR/PWM ${width}/${periodTicks}`, seed, direction, periodTicks,
                    config, output, levelsAt, pins: pwm | dir, inactive, rising: pwm, falling: pwm });
            }
            for (const count of [1, 3, 5]) {
                const legs = fixture.halfBridge.legs.slice(0, count);
                const output = { periodTicks, legs: legs.map((_, index) => count === 5 && index > 2 ?
                    { phaseTicks: 0, highTicks: index === 3 ? 0 : periodTicks, lowToHighTicks: 0, highToLowTicks: 0 } :
                    { phaseTicks: index < 2 ? 0 : 6 + seed % 5, highTicks: 10 + (seed + index) % 9,
                        lowToHighTicks: 4 + index % 2, highToLowTicks: 7 + index % 2 }) };
                let inactive = 0, pins = 0, rising = 0, falling = 0;
                legs.forEach(({ high, low, highActiveHigh = true, lowActiveHigh = true }) => {
                    pins |= bit(high) | bit(low);
                    if (!highActiveHigh) inactive |= bit(high);
                    if (!lowActiveHigh) inactive |= bit(low);
                    const observeHighAssertion = seedName === "fixed";
                    for (const [pin, positive] of [[high, highActiveHigh === observeHighAssertion],
                        [low, lowActiveHigh !== observeHighAssertion]]) {
                        if (pin in fixture.halfBridge.timers) {
                            if (positive) rising |= bit(pin);
                            else falling |= bit(pin);
                        }
                    }
                });
                const levelsAt = tick => legs.reduce((values, { high, low }, index) => {
                    const { phaseTicks, highTicks, lowToHighTicks, highToLowTicks } = output.legs[index];
                    if (highTicks === 0) return values ^ bit(low);
                    if (highTicks === periodTicks) return values ^ bit(high);
                    if (tick < phaseTicks) return values;
                    const cycle = (tick - phaseTicks) % periodTicks;
                    if (cycle >= lowToHighTicks && cycle < lowToHighTicks + highTicks) return values ^ bit(high);
                    if (cycle >= lowToHighTicks + highTicks + highToLowTicks) return values ^ bit(low);
                    return values;
                }, inactive);
                const scenario = { preset: "halfBridge", label: `half-bridge ${count} leg(s)`, seed, direction, periodTicks,
                    config: { legs }, output, levelsAt, pins, inactive, rising, falling };
                scenarios.push(scenario);
                if (count === 1 && direction === "target-to-probe") {
                    const lowBegins = output.legs[0].lowToHighTicks + output.legs[0].highTicks + output.legs[0].highToLowTicks;
                    scenarios.push({ ...scenario, label: "half-bridge deliberate logic overlap", overlap: true,
                        levelsAt: tick => levelsAt(tick) ^ (tick >= lowBegins + 3 && tick < lowBegins + 9 ? bit(legs[0].high) : 0) });
                }
            }
        }
    }
    return scenarios;
}

export function referenceEdges(scenario, ticks = scenario.periodTicks * 2) {
    const edges = [];
    let levels = scenario.inactive;
    for (let tick = 0; tick < ticks; ++tick) {
        const next = scenario.levelsAt(tick);
        if (next !== levels) edges.push({ tick, levels: next, changed: next ^ levels });
        levels = next;
    }
    return edges;
}

export function fixtureRequest(scenario, cycleTicks, clockHz = 8000000) {
    const playback = scenario.direction === "target-to-probe";
    const edges = referenceEdges(scenario);
    assert.ok(edges.length && edges.length <= capacity);
    const lead = playback ? playbackLeadMs * clockHz / 1000 : 0;
    const window = playback ? lead + 2 * scenario.periodTicks * cycleTicks : (2 * scenario.periodTicks - 4) * cycleTicks;
    const request = Buffer.alloc(512);
    [0, playback ? 2 : 1, scenario.pins, scenario.inactive, playback ? 0 : scenario.rising,
        playback ? 0 : scenario.falling, window, playback ? edges.length : 0]
        .forEach((value, index) => request.writeUInt32LE(value, index * 4));
    if (playback) edges.forEach(({ tick, levels }, index) => {
        request.writeUInt32LE(lead + tick * cycleTicks, 64 + 4 * index);
        request.writeUInt16LE(levels, 320 + 2 * index);
    });
    return { request, edges, window, lead };
}

export function parseFixture(buffer) {
    const fields = ["completion", "mode", "pins", "initial", "rising", "falling", "window", "count", "ready", "go", "status",
        "clockHz", "maxPollCycles", "maxTimerReadCycles", "overcaptures", "observed"];
    const result = Object.fromEntries(fields.map((name, index) => [name, buffer.readUInt32LE(index * 4)]));
    if (result.observed > capacity) throw new Error("Invalid logic fixture record count");
    const gpio = [], timer = [];
    for (let index = 0; index < result.observed; ++index) {
        const tick = buffer.readInt32LE(64 + 4 * index), tag = buffer.readUInt16LE(320 + 2 * index);
        if (tag & flags.timer) timer.push({ tick, pin: tag & 15, falling: Boolean(tag & flags.falling) });
        else gpio.push({ tick, levels: tag });
    }
    return { ...result, observedCycles: buffer.readUInt32LE(448), gpio, timer };
}

function verdict(checks) {
    return checks.some(check => check.status === "FAIL") ? "FAIL" :
        checks.some(check => check.status === "INCONCLUSIVE") ? "INCONCLUSIVE" : "PASS";
}

export function assessLogicTrial(scenario, plan, target, probe, cycleTicks) {
    const playback = scenario.direction === "target-to-probe";
    const checks = [];
    const check = (name, pass) => checks.push({ name, status: pass ? "PASS" : "FAIL" });
    const compare = (name, measured, expected, uncertainty, limit) => {
        const error = Number.isFinite(measured) ? Math.abs(measured - expected) : Infinity;
        const status = error + uncertainty <= limit ? "PASS" : error - uncertainty > limit ? "FAIL" : "INCONCLUSIVE";
        checks.push({ name, status, measured, expected, uncertainty, limit });
    };
    check("fixture completed without overflow", target.status === 0 && target.overcaptures === 0);
    check("probe stopped without overrun", probe.state === "stopped" && probe.captureOverruns === 0);
    if (playback) {
        check("target playback states", target.gpio.length === plan.edges.length &&
            target.gpio.every((sample, index) => sample.levels === plan.edges[index].levels));
        target.gpio.slice(0, plan.edges.length).forEach((sample, index) => compare(`target write ${index}`, sample.tick,
            plan.lead + plan.edges[index].tick * cycleTicks, 1, cycleTicks));
        if (scenario.preset === "dirPwm") {
            const { activeTicks } = scenario.output;
            if (activeTicks === 0 || activeTicks === scenario.periodTicks) {
                const final = plan.edges.at(-1).levels;
                check("static PWM level without inferred timing", probe.periodTicks === null && probe.duty === null &&
                    probe.observedTicks > scenario.periodTicks && probe.observedLevels?.pwm === Boolean(final & bit(scenario.config.bindings.pwm)));
            } else {
                compare("PWM period", probe.periodTicks, scenario.periodTicks, 1, 2);
                compare("PWM active width", probe.activeTicks, activeTicks, 1, 2);
                const { pwm, direction } = scenario.config.bindings;
                const pwmEdges = plan.edges.filter(edge => edge.changed & bit(pwm));
                const dirEdges = plan.edges.filter(edge => edge.changed & bit(direction));
                const lastDir = dirEdges.at(-1).tick;
                check("DIR reversal captured", probe.directionEdges === dirEdges.length);
                compare("DIR after PWM", probe.directionAfterPwmTicks,
                    lastDir - pwmEdges.filter(edge => edge.tick <= lastDir).at(-1).tick, 1, 2);
                compare("PWM after DIR", probe.pwmAfterDirectionTicks, pwmEdges.at(-1).tick - lastDir, 1, 2);
            }
        } else {
            check("half-bridge observation count", probe.legs.length === scenario.output.legs.length);
            probe.legs.forEach((leg, index) => {
                const requested = scenario.output.legs[index];
                check(`leg ${index + 1} overlap`, scenario.overlap ? leg.overlaps >= 1 : leg.overlaps === 0);
                if (scenario.overlap) return;
                if (!requested.highTicks || requested.highTicks === scenario.periodTicks) {
                    const { high, low } = scenario.config.legs[index], final = plan.edges.at(-1).levels;
                    check(`leg ${index + 1} static`, leg.lowToHighTicks === null && leg.highToLowTicks === null &&
                        leg.observedLevels?.high === Boolean(final & bit(high)) && leg.observedLevels?.low === Boolean(final & bit(low)));
                } else {
                    compare(`leg ${index + 1} low-to-high`, leg.lowToHighTicks, requested.lowToHighTicks, 1, 2);
                    compare(`leg ${index + 1} high-to-low`, leg.highToLowTicks, requested.highToLowTicks, 1, 2);
                }
            });
        }
    } else {
        const first = plan.edges[0].tick;
        const expected = plan.edges.filter(edge => (edge.tick - first) * cycleTicks <= plan.window);
        check("target capture initial level", target.initial === scenario.inactive);
        check("target observation reached requested duration", target.observedCycles >= plan.window);
        check("target GPIO state sequence", target.gpio.length === expected.length &&
            target.gpio.every((sample, index) => sample.levels === expected[index].levels));
        const origin = target.gpio[0]?.tick ?? 0;
        target.gpio.slice(0, expected.length).forEach((sample, index) => compare(`target GPIO edge ${index}`, sample.tick - origin,
            (expected[index].tick - first) * cycleTicks, target.maxPollCycles, 2 * cycleTicks));
        const expectedTimer = expected.flatMap(edge => Array.from({ length: 10 }, (_, pin) => {
            const mask = bit(pin), falling = !(edge.levels & mask);
            return (edge.changed & mask) && ((falling ? scenario.falling : scenario.rising) & mask) ?
                { tick: (edge.tick - first) * cycleTicks, pin, falling } : null;
        }).filter(Boolean));
        const sort = (left, right) => left.pin - right.pin || Number(left.falling) - Number(right.falling) || left.tick - right.tick;
        expectedTimer.sort(sort);
        const actualTimer = [...target.timer].sort(sort);
        check("independent timer edge identities", actualTimer.length === expectedTimer.length &&
            actualTimer.every((edge, index) => edge.pin === expectedTimer[index].pin && edge.falling === expectedTimer[index].falling));
        actualTimer.slice(0, expectedTimer.length).forEach((edge, index) => compare(`timer PA${edge.pin} edge ${index}`, edge.tick - origin,
            expectedTimer[index].tick, target.maxPollCycles + target.maxTimerReadCycles + 1, 2 * cycleTicks));
    }
    return { verdict: verdict(checks), checks };
}

export async function exercise(options, fixture, scenario, probe, runFixture = runSramAgent) {
    const cycleTicks = fixture.clockHz * fixture.tickUs / 1000000;
    const plan = fixtureRequest(scenario, cycleTicks, fixture.clockHz);
    const playback = scenario.direction === "target-to-probe";
    const route = probe[scenario.preset];
    const mailbox = options.addresses.resultAddress;
    let observed;
    const result = await runFixture({ ...options, request: plan.request, memory: new SwdMemory(probe), timeoutMs: 4500,
        resetObserverAfterAgent: true, expectedClockHz: fixture.clockHz, afterAgentStart: async memory => {
            const readyDeadline = performance.now() + 700;
            while (!await memory.read32(mailbox + 32)) {
                if (performance.now() >= readyDeadline) throw new Error("Logic fixture did not publish readiness");
                await delay(5);
            }
            const { handle, tickUs } = await route.create(playback ? scenario.config : { ...scenario.config, output: scenario.output });
            try {
                assert.equal(tickUs, fixture.tickUs, "Probe nominal timing differs from fixture");
                if (playback) await memory.write32(mailbox + 36, 1);
                await route.arm(handle, armDurationUs);
                await delay((playback ? playbackLeadMs : 0) + 25);
                const state = await route.read(handle);
                await route.stop(handle);
                observed = state.state === "running" ? await route.read(handle) : state;
            } finally {
                try { await route.unlink(handle); }
                catch (error) { await delay(armDurationUs / 1000 + 20); throw error; }
                finally { if (playback) await memory.write32(mailbox + 36, 2); }
            }
        } });
    const target = parseFixture(result.result);
    const timerRoutes = scenario.preset === "dirPwm" ? fixture.dirPwm.timers : fixture.halfBridge.timers;
    const independent = Object.entries(timerRoutes).filter(([pin]) => (target.rising | target.falling) & bit(Number(pin)))
        .map(([pin, timer]) => ({ pin: Number(pin), timer, rising: Boolean(target.rising & bit(Number(pin))),
            falling: Boolean(target.falling & bit(Number(pin))) }));
    const polled = playback ? [] : Array.from({ length: 10 }, (_, pin) => pin).filter(pin => scenario.pins & bit(pin));
    return { seed: scenario.seed, label: scenario.label, direction: scenario.direction, config: scenario.config, output: scenario.output,
        tickUs: fixture.tickUs, targetResolutionNs: 1e9 / fixture.clockHz, target, probe: observed, independent, polled,
        restoration: result.cleanup, ...assessLogicTrial(scenario, plan, target, observed, cycleTicks) };
}

async function campaign(options, fixture, probe, output) {
    const { progress } = options, planned = logicScenarios(fixture), trials = [];
    let error, postflight;
    try {
        assert.equal((await probe.system.info()).profile, fixture.profile);
        const capabilities = await probe.system.capabilities();
        assert.ok(capabilities.dirPwm && capabilities.halfBridge, "Both logic presets are required");
        for (const scenario of planned) {
            const rate = 1e6 / (scenario.periodTicks * fixture.tickUs);
            const details = `${scenario.label}, ${scenario.direction}, seed ${scenario.seed}, ${rate.toFixed(3)} Hz`;
            const started = performance.now();
            progress.begin(details);
            const trial = await exercise(options, fixture, scenario, probe);
            trials.push(trial);
            progress.complete(`${details} | ${trial.verdict} | elapsed ${((performance.now() - started) / 1000).toFixed(2)} s`);
        }
    } catch (failure) { error = failure; progress.failure(failure); }
    finally {
        progress.end();
        progress.phase("postflight: verifying Master and passive HIL pins");
        try {
            const info = await probe.system.info(), pins = [];
            for (let pin = 0; pin < 16; ++pin) pins.push(await probe.gpio.status(pin));
            postflight = { info, pins, passive: pins.every(pin => !pin.outputEnabled && !pin.pullUp && !pin.pullDown && !pin.driver) };
            assert.ok(postflight.passive, "Not all HIL pins are passive");
        } catch (failure) {
            progress.failure(failure);
            error = error ? new AggregateError([error, failure], "Campaign and postflight failed") : failure;
        }
        progress.phase("writing qualification evidence");
        await writeFile(output, `${JSON.stringify({ schemaVersion: 1, experimental: true, serial: options.serial, uid: options.expectedUid,
            fixtureSha256: options.expectedAgentSha256, observerSha256: options.observerSha256, fixture, trials, postflight,
            error: error ? String(error.stack ?? error) : null }, null, 2)}\n`, { flag: "wx" });
        progress.phase("qualification evidence written");
    }
    if (error) throw error;
    if (trials.some(trial => trial.verdict !== "PASS")) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const [approval, serial, expectedUid, directory, expectedAgentSha256, observerPath, observerSha256, output, ...extra] = process.argv.slice(2);
    assert.ok(approval === "--authorized-bench" && /^[0-9a-f]{16}$/i.test(serial ?? "") &&
        /^[0-9a-f]{24}$/i.test(expectedUid ?? "") && /^[0-9a-f]{64}$/i.test(expectedAgentSha256 ?? "") &&
        directory && observerPath && /^[0-9a-f]{64}$/i.test(observerSha256 ?? "") && output && !extra.length,
    "Usage: node host/tools/logic-presets-campaign.mjs --authorized-bench SERIAL UID AGENT_DIR AGENT_SHA256 OBSERVER_BIN OBSERVER_SHA256 REPORT.json");
    const fixture = JSON.parse(await readFile(fixtureUrl, "utf8"));
    const options = { serial, expectedUid, expectedAgentSha256, observerSha256, addresses: agentAddresses(directory),
        image: await readFile(join(directory, "agent.bin")), observerImage: await readFile(observerPath) };
    const progress = createCampaignProgress();
    let probe;
    try {
        progress.phase("connecting for Profile A logic qualification");
        progress.plan(logicScenarios(fixture).length);
        probe = await CortexProbe.connect({ serial });
        progress.response();
        probe.on("response", progress.response);
        await campaign({ ...options, progress }, fixture, probe, output);
    } finally {
        probe?.off("response", progress.response);
        progress.close();
        await probe?.close();
    }
}