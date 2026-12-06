import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { CortexProbe } from '../src/index.js';
import { createCampaignProgress } from '../src/campaign-progress.js';
import { SwdMemory } from '../src/swd.js';
import { runSramAgent } from '../src/stm32-sram-runner.js';
import { carrierClockDiagnostic, encodeCarrier, extendCarrierCapture, synchronousEdges } from './carrier-reference.mjs';
import { agentAddresses } from './motion-preset-example.mjs';

const [approval, baseline, directory, observerPath, output, selection, ...extra] = process.argv.slice(2);
assert.ok(['--validate', '--authorized-bench'].includes(approval) && baseline && directory && observerPath && output &&
    (!selection || ['--smoke', '--controls'].includes(selection) || /^--rate=(1000|5000|10000|15000|20000)$/.test(selection)) && !extra.length,
    'Usage: carrier-forward-bench.mjs --validate|--authorized-bench REPLAY_LOG FIXTURE_DIR OBSERVER_BIN REPORT.jsonl [--smoke|--controls|--rate=HZ]');
const serial = '06CA3118C2203560';
const buildId = 'carrier-7d16513-profile-a';
const expectedUid = '1f0037000831343039303142';
const expectedAgentSha256 = '843252bd9fdf3ef63d4f1afd2195ebcbed4c8540289ae96518f3ae60ad63d747';
const observerSha256 = '9f6693551c9402a870e25bb608e7eb7c26ee9b3343057d23c924d1ed8dd75375';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const [log, image, observerImage] = await Promise.all([readFile(baseline, 'utf8'), readFile(join(directory, 'agent.bin')), readFile(observerPath)]);
assert.ok(log.includes(`"buildId":"${buildId}"`));
assert.equal(digest(image), expectedAgentSha256);
assert.equal(digest(observerImage), observerSha256);
const vectors = log.split('\n').filter(line => line.startsWith('Frozen forward: ')).map(line => JSON.parse(line.slice(16)));
assert.equal(vectors.length, 13);
for (const vector of vectors) {
    assert.deepEqual(vector.expectedLines.map(line => line.pin), [8, 7, 9, 15, 10]);
    assert.equal(vector.capture.mask, 0x8780);
    assert.equal(vector.capture.pin, 8);
    assert.equal(vector.capture.width, 16);
    encodeCarrier(vector.carrier, vector.frames);
}
if (approval === '--validate') {
    console.log(`Validated ${vectors.length} frozen forward vectors, replay SHA-256 ${digest(log)}`);
    process.exit(0);
}

const trials = selection === '--smoke' ? vectors.filter(vector => vector.rate === 20000 && vector.seed === 42 &&
    vector.alignment === 'center' && vector.carrier.dtg === 8) : selection === '--controls'
    ? vectors.filter(vector => vector.alignment === 'edge' || vector.carrier.dtg !== 8) : selection
    ? vectors.filter(vector => vector.rate === Number(selection.slice(7))) : vectors;
const write = record => appendFile(output, `${JSON.stringify(record)}\n`);
await writeFile(output, `${JSON.stringify({ serial, buildId, expectedUid, expectedAgentSha256, observerSha256,
    baselineSha256: digest(log), unobserved: ['W_L/PB1'] })}\n`, { flag: 'wx' });
const progress = createCampaignProgress();
let probe;
async function passive() {
    const info = await probe.system.info();
    assert.equal(info.buildId, buildId);
    assert.equal(info.profile, 'blackpill-bluepill-profile-a');
    for (let pin = 0; pin < 16; pin++) {
        const state = await probe.gpio.status(pin);
        assert.ok(!state.outputEnabled && !state.pullUp && !state.pullDown && !state.driver, `GP${pin} is not passive`);
    }
    return info;
}

async function exercise(vector, attempt) {
    const { rate, seed, alignment, carrier, frames, capture, expectedLines, uncertainty } = vector;
    progress.phase(`${rate} Hz seed ${seed} ${alignment} DTG=${carrier.dtg}, trial ${attempt}`);
    const addresses = agentAddresses(directory);
    let status;
    let acquisition;
    const runs = [];
    const result = await runSramAgent({ serial, expectedUid, addresses, image, expectedAgentSha256, observerImage,
        observerSha256, memory: new SwdMemory(probe), request: encodeCarrier(carrier, frames), progress,
        resetObserverAfterAgent: true, timeoutMs: 4500, afterAgentStart: async memory => {
            const deadline = performance.now() + 700;
            while (!(await memory.read32(addresses.resultAddress + 20))) {
                assert.ok(performance.now() < deadline, 'Carrier fixture did not publish readiness');
                await delay(2);
            }
            await probe.gpio.receive(capture.mask);
            try {
                const { capacityWords } = await probe.capture.limits();
                acquisition = extendCarrierCapture(capture, capacityWords, frames.length > 5 ? 128 : 0);
                await probe.capture.start(acquisition);
                await memory.write32(addresses.resultAddress + 24, 1);
                do {
                    status = await probe.capture.status();
                    if (status.state !== 'running') break;
                    await delay(5);
                } while (performance.now() < deadline);
                if (status.state !== 'done') return;
                assert.equal(status.count, acquisition.count);
                for (let offset = 0; offset < status.count;) {
                    const chunk = await probe.capture.readRle(offset);
                    runs.push(...chunk.runs);
                    offset = chunk.nextOffset;
                }
            } finally {
                try { await probe.capture.cancel(); }
                finally { await probe.gpio.release(); }
            }
        } });
    const fixtureStatus = result.result.readUInt32LE(28);
    const emitted = result.result.readUInt32LE(36);
    const captureState = status?.state;
    let divergence;
    let matchingTopology = captureState === 'done';
    const lines = [];
    if (captureState === 'done') {
        const ticksPerSample = 8000000 / status.sampleHz;
        const visible = ([tick]) => tick > uncertainty && tick < capture.count * ticksPerSample - uncertainty;
        const observed = synchronousEdges(runs, acquisition.count, capture.mask);
        for (const { pin, edges } of expectedLines) {
            const wanted = edges.map(([tick, level], index) => [tick, level, Math.floor(index / 2)]).filter(visible);
            const measured = observed.filter(edge => edge.changed & (1 << pin))
                .map(edge => [edge.index * ticksPerSample, Boolean(edge.levels & (1 << pin))]).filter(visible);
            for (let edge = 0; edge < Math.max(wanted.length, measured.length); edge++) {
                const expected = wanted[edge], actual = measured[edge];
                if (!expected || !actual || expected[1] !== actual[1]) matchingTopology = false;
                if (!expected || !actual || expected[1] !== actual[1] || Math.abs(expected[0] - actual[0]) > uncertainty) {
                    divergence ??= { rate, seed, frame: expected?.[2] ?? null, pin, expected, actual, uncertainty };
                }
            }
            lines.push({ pin, expected: wanted, observed: measured });
        }
    }
    const complete = captureState === 'done' && status.sampleHz === vector.sampleHz && fixtureStatus === 0 && emitted === frames.length;
    const pass = complete && !divergence;
    await write({ rate, seed, alignment, dtg: carrier.dtg, actualHz: carrier.actualHz, attempt, captureState,
        sampleHz: status?.sampleHz, overrun: captureState === 'overflow', fixtureStatus, emitted, lines, divergence, pass,
        clockDiagnostic: complete ? carrierClockDiagnostic(lines, status.sampleHz, uncertainty) : null,
        capture: { frozenCount: capture.count, acquisition, count: status?.count, divisor256: status?.divisor256 }, runs,
        boundaryCycles: frames.map((_, frame) => result.result.readUInt32LE(232 + 4 * frame)),
        cleanup: result.cleanup });
    return { pass, timingOnly: complete && matchingTopology };
}

try {
    probe = await CortexProbe.connect({ serial });
    probe.on('response', progress.response);
    await passive();
    progress.plan(trials.length);
    for (const trial of trials) {
        const first = await exercise(trial, 1);
        if (!first.pass) {
            const repeated = await exercise(trial, 2);
            if (!first.timingOnly || !repeated.timingOnly) throw new Error('Acquisition or edge topology failed; see the report');
        }
        progress.complete(first.pass ? 'pass' : 'timing mismatch; repeated');
    }
} catch (error) {
    await write({ failure: error.message });
    throw error;
} finally {
    try { if (probe) await write({ postflight: await passive(), passivePins: 16 }); }
    finally {
        progress.close();
        probe?.off('response', progress.response);
        await probe?.close();
    }
}