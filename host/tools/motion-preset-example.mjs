import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { CortexProbe, ProbeError } from "../src/index.js";
import { createCampaignProgress } from "../src/campaign-progress.js";
import { SwdMemory } from "../src/swd.js";
import { runSramAgent } from "../src/stm32-sram-runner.js";

const completion = 0x4d4f544e;
const fixtureUrl = new URL("../../targets/stm32f103c8/sram-agent/motion-fixture.json", import.meta.url);

export function agentAddresses(directory) {
    const symbols = new Map(execFileSync("arm-none-eabi-nm", ["-n", join(directory, "agent.elf")], { encoding: "utf8" })
        .split("\n").map(line => line.match(/^([0-9a-f]+) \w _agent_(\w+)$/)).filter(Boolean)
        .map(([, address, name]) => [name, Number.parseInt(address, 16)]));
    const symbol = name => { assert.ok(symbols.has(name), `Missing agent symbol ${name}`); return symbols.get(name); };
    const resultAddress = symbol("result_start");
    return { loadAddress: symbol("vector_start"), vectorAddress: symbol("vector_start"),
        entryAddress: symbol("entry") | 1, returnTrapAddress: symbol("return_trap") | 1,
        bssStart: symbol("bss_start"), bssLength: symbol("bss_end") - symbol("bss_start"),
        stackBottom: symbol("stack_bottom"), stackPointer: symbol("stack_top"), resultAddress,
        resultLength: symbol("result_end") - resultAddress, completionAddress: resultAddress, completionValue: completion };
}

export function summarizeTrial(result, probeResult, periodUs) {
    assert.equal(result.length, 512);
    assert.equal(result.readUInt32LE(0), completion);
    const [status, clockHz, emitted, observed, invalid, unmatched, maxPollCycles, initialEdges] =
        Array.from({ length: 8 }, (_, index) => result.readUInt32LE(16 + index * 4));
    assert.ok(emitted <= 32);
    const checkpoints = Array.from({ length: 3 }, (_, index) => {
        const expected = result.readInt32LE(48 + index * 4), position = result.readInt32LE(60 + index * 4);
        return { expected, position, error: position - expected };
    });
    const errors = { inputDeficit: Math.max(0, emitted - probeResult.steps), probeOverrun: probeResult.overruns,
        probeCaptureOverruns: probeResult.captureOverruns, outputQueueOverruns: probeResult.queueOverruns,
        fixtureCaptureOverrun: null, invalid, unmatched, initialEdges, returnedEdgeDeficit: 4 * emitted - observed };
    const pass = status === 0 && emitted > 0 && probeResult.state === "running" && emitted === probeResult.steps &&
        probeResult.position * 4 === checkpoints.at(-1).expected && !probeResult.setupViolations && !probeResult.holdViolations &&
        checkpoints.every(point => point.error === 0) && Object.values(errors).every(value => !value);
    const resolutionNs = clockHz ? 1e9 / clockHz : null;
    const sampleCycles = Array.from({ length: emitted }, (_, index) => result.readUInt32LE(72 + index * 4));
    const samples = sampleCycles.filter(cycles => cycles > 0 && cycles < clockHz)
        .map(cycles => cycles * resolutionNs / 1000).sort((first, second) => first - second);
    const percentile = fraction => samples[Math.max(0, Math.ceil(samples.length * fraction) - 1)];
    return { pass, status, periodUs, rateHz: 1e6 / periodUs, resolutionNs, emitted, observed, checkpoints, errors, probeResult,
        maxPollCycles, maxPollUs: maxPollCycles * resolutionNs / 1000, sampleCount: samples.length, rawLatencyCycles: sampleCycles,
        latencyUs: pass && samples.length === emitted ? { min: samples[0], p50: percentile(0.5), p95: percentile(0.95), max: samples.at(-1),
            peakToPeakJitter: samples.at(-1) - samples[0] } : null };
}

async function trial(options, fixture, seed, periodUs, routeIndex) {
    const selected = fixture.routes[routeIndex], other = fixture.routes[1 - routeIndex];
    const request = Buffer.alloc(512);
    request.writeUInt32LE(seed, 4);
    request.writeUInt32LE(periodUs * fixture.clockHz / 1e6, 8);
    request.writeUInt32LE(selected.pair, 12);
    const active = new Set();
    let probeResult, release;
    const config = route => ({ bindings: route.bindings, initialAB: 0, setupTicks: 3, holdTicks: 3, responseTicks: 4, spacingTicks: 2 });
    const conflict = error => error instanceof ProbeError && error.status === 5;
    const capture = await runSramAgent({ ...options, request, timeoutMs: 4500, resetObserverAfterAgent: true,
        afterAgentStart: async memory => {
            const { motion } = memory.probe;
            try {
                const old = await motion.create(config(selected));
                active.add(old.handle);
                const unrelated = await motion.create(config(other));
                active.add(unrelated.handle);
                await assert.rejects(motion.rebind(old.handle, config(other)), conflict);
                assert.equal((await motion.read(old.handle)).state, "idle");
                const replacement = await motion.rebind(old.handle, config(selected));
                active.add(replacement.handle);
                active.delete(old.handle);
                await assert.rejects(motion.arm(old.handle, 1000), conflict);
                await motion.arm(unrelated.handle, 1_600_000);
                await motion.arm(replacement.handle, 1_600_000);
                await delay(130 + Math.ceil(27 * periodUs / 1000));
                probeResult = await motion.read(replacement.handle, { diagnostics: true });
                await motion.unlink(replacement.handle);
                active.delete(replacement.handle);
                await assert.rejects(motion.read(replacement.handle), conflict);
                const continuing = await motion.read(unrelated.handle);
                if (probeResult.state === "running") assert.notEqual(continuing.state, "expired");
                await motion.stop(unrelated.handle);
                await motion.unlink(unrelated.handle);
                active.delete(unrelated.handle);
                const inputLevels = await memory.read32(0x40010808);
                release = { method: "STM32 receiver pull-up levels after unlink", inputLevels,
                    expectedMask: 0xc3, high: (inputLevels & 0xc3) === 0xc3 };
                assert.ok(release.high, "Released receivers did not return high under fixture pull-ups");
            } finally {
                let cleanupFailed = false;
                for (const handle of active) {
                    try { await motion.unlink(handle); }
                    catch { cleanupFailed = true; }
                }
                if (cleanupFailed) await delay(1700);
            }
        } });
    return { seed, timer: selected.timer, ...summarizeTrial(capture.result, probeResult, periodUs), release, observerRecovery: capture.cleanup };
}

export async function campaign(options, fixture, probe, output, runTrial = trial) {
    const { progress } = options;
    const trials = [];
    const seeds = Object.values(fixture.seeds);
    const run = async (period, repeats) => {
        const group = [];
        for (let repeat = 0; repeat < repeats; repeat++) for (const seed of seeds) {
            const started = performance.now();
            const details = `seed ${seed}, ${(1000 / period).toFixed(3)} ksteps/s`;
            progress.begin(details);
            const measurement = await runTrial({ ...options, memory: new SwdMemory(probe) }, fixture, seed, period, repeat % 2);
            trials.push(measurement);
            group.push(measurement);
            progress.complete(`${details} | ${measurement.pass ? "PASS" : `FAIL (${measurement.status})`}` +
                ` | elapsed ${((performance.now() - started) / 1000).toFixed(2)} s`);
        }
        return group;
    };
    let firstFailure = -1, resultError, finalState;
    try {
        progress.phase("initial sweep");
        for (const [index, period] of fixture.periodsUs.entries()) {
            if ((await run(period, 1)).some(result => !result.pass)) { firstFailure = index; break; }
        }
        if (firstFailure >= 0) {
            const repeatPeriods = fixture.periodsUs.slice(Math.max(0, firstFailure - 1), firstFailure + 2);
            progress.phase("repeat sweep");
            progress.plan(trials.length + repeatPeriods.length * 4 * seeds.length);
            for (const period of repeatPeriods) await run(period, 4);
        }
    } catch (error) {
        progress.failure(error);
        resultError = error;
    } finally {
        progress.end();
        progress.phase("postflight: verifying Master and passive pins");
        try {
            const info = await probe.system.info();
            const pins = [];
            for (let pin = 0; pin < 16; pin++) pins.push(await probe.gpio.status(pin));
            finalState = { info, pins, passive: pins.every(pin => !pin.outputEnabled && !pin.pullUp && !pin.pullDown && !pin.driver) };
            assert.ok(finalState.passive, "Not all 16 probe HIL pins are passive");
        } catch (error) {
            progress.failure(error);
            resultError = resultError ? new AggregateError([resultError, error], "Campaign and final verification failed") : error;
        }
        const grouped = [...new Set(trials.map(result => result.rateHz))];
        const verified = grouped.filter(rate => trials.filter(result => result.rateHz === rate).every(result => result.pass));
        const failing = trials.filter(result => !result.pass).map(result => result.rateHz);
        progress.phase("writing campaign evidence");
        await writeFile(output, `${JSON.stringify({ experimental: true, serial: options.serial, uid: options.expectedUid,
            fixtureSha256: options.expectedAgentSha256, observerSha256: options.observerSha256, fixture,
            highestPassingHz: verified.length ? Math.max(...verified) : null,
                lowestObservedFailingHz: failing.length ? Math.min(...failing) : null, trials, finalState,
                error: resultError ? String(resultError.stack ?? resultError) : null }, null, 2)}\n`, { flag: "wx" });
            progress.phase("campaign evidence written");
    }
    if (resultError) throw resultError;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const [approval, serial, expectedUid, directory, expectedAgentSha256, observerPath, observerSha256, output, ...extra] = process.argv.slice(2);
    assert.ok(approval === "--authorized-bench" && /^[0-9a-f]{16}$/i.test(serial ?? "") &&
        expectedUid && directory && expectedAgentSha256 && observerPath && observerSha256 && output && !extra.length,
        "Usage: node host/tools/motion-preset-example.mjs --authorized-bench SERIAL UID AGENT_DIR AGENT_SHA256 OBSERVER_BIN OBSERVER_SHA256 REPORT.json");
    const fixture = JSON.parse(await readFile(fixtureUrl, "utf8"));
    const options = { serial, expectedUid, expectedAgentSha256, observerSha256, addresses: agentAddresses(directory),
        image: await readFile(join(directory, "agent.bin")), observerImage: await readFile(observerPath) };
    const progress = createCampaignProgress();
    let probe;
    try {
        progress.phase("connecting and checking motion diagnostics");
        progress.plan(fixture.periodsUs.length * Object.values(fixture.seeds).length);
        probe = await CortexProbe.connect({ serial });
        progress.response();
        probe.on("response", progress.response);
        assert.equal((await probe.system.info()).profile, fixture.profile);
        assert.equal((await probe.system.capabilities()).stepDirQuadratureDiagnostics, true,
            "The installed firmware lacks the qualification build's motion diagnostics");
        await campaign({ ...options, progress }, fixture, probe, output);
    } finally {
        progress.close();
        probe?.off("response", progress.response);
        await probe?.close();
    }
}