'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const directory = process.argv[2];
assert.ok(directory, 'Usage: node tests/replay_macro_tim1.cjs ARCHIVE_DIR [SWEEP_DIR] [MATCHED_DIR]');
function load(name, digest) {
    const bytes = readFileSync(join(directory, name));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), digest, name);
    return JSON.parse(bytes);
}

const timing = load('macro-checkpoint2-report.json', 'f67e74288cf8d587a07a2e929eb0e55dc62755d050365d0ca5e9aff6ebbc5614');
if (process.argv[4]) {
    const capture = readFileSync(join(process.argv[4], 'capture.json'));
    assert.equal(createHash('sha256').update(capture).digest('hex'),
        'f24829451f62d002342b11c87effdeaa2e76245206f6e9fedc27d54a1257d32f');
    const { reasonBefore, matched, granted, passive, postflightInfo, postflightNonce } = JSON.parse(capture);
    assert.equal(reasonBefore, 0);
    assert.deepEqual(matched.map(trial => [trial.reset, trial.reason]),
        [[false, 0], [true, 1], [true, 1], [true, 1], [false, 1]]);
    const widths = ({ samples: [, rises, falls], overcapture, dmaFlags }, period) => {
        assert.equal(overcapture | dmaFlags, 0);
        assert.equal(rises.length, falls.length);
        return falls.map((fall, index) => (rises[index] - fall + period) % period);
    };
    assert.deepEqual(matched.map(trial => widths(trial, 60000)), [[], [28295], [28079], [28205], []]);
    assert.deepEqual(granted.map(trial => [trial.parameter, widths(trial, trial.parameter === 6 ? 20000 : 60000)]),
        [[4, [28138]], [5, [28213]], [6, [1784, 8139]]]);
    assert.equal(postflightInfo.buildId, 'aea81a9b7aec1f5202c8e14a');
    assert.ok(postflightNonce);
    assert.deepEqual(passive, Array.from({ length: 16 }, (_, pin) => pin));
    console.log('Matched watchdog: three no-grant lows, two no-reset controls without edges, passive postflight');
}
const { release } = load('macro-checkpoint2-release.json', '7b76ccb55efdd6355f1ec287e0b722eb895f0db0640886ac4f72ef01b33ff74c');
const ranges = [];
for (const mode of ['idle', 'loaded']) {
    const { samples: [stimulus, rise, fall], status, overcapture, dmaFlags } = timing[mode];
    assert.equal(stimulus.length, 37);
    assert.ok(stimulus.every(tick => tick === 5004));
    assert.equal(rise.length, fall.length);
    assert.equal(overcapture | dmaFlags | status.missedDeadlines | status.rejectedPulses, 0);
    const pulses = fall.map((tick, index) => ({ delay: tick - stimulus[0], width: rise[index] - tick }));
    if (mode === 'idle') {
        const stopped = pulses.pop();
        assert.deepEqual(stopped, { delay: 898, width: 187 });
        console.log('Excluded final idle pulse:', stopped);
    }
    const partition = pulses.findIndex(pulse => pulse.delay > 700);
    assert.equal(partition, 18);
    for (const [index, group] of [pulses.slice(0, partition), pulses.slice(partition)].entries()) {
        const observed = group.map(pulse => pulse.delay);
        assert.ok(group.every(pulse => pulse.width >= 401 && pulse.width <= 403));
        ranges.push([mode, index === 0 ? 502 : 902, observed.length, Math.min(...observed), Math.max(...observed)]);
    }
}
assert.deepEqual(ranges, [
    ['idle', 502, 18, 496, 500], ['idle', 902, 17, 894, 898],
    ['loaded', 502, 18, 496, 500], ['loaded', 902, 17, 894, 898]
]);
console.table(ranges.map(([mode, requested, count, min, max]) => ({ mode, requested, count, min, max })));

const modularWidths = {};
for (const [name, data] of Object.entries(release)) {
    const [stimulus, rise, fall] = data.samples;
    const period = name === 'stallAsserted' ? 20000 : 60000;
    assert.equal(data.overcapture | data.dmaFlags, 0);
    assert.ok(stimulus.every(tick => tick === (period === 20000 ? 18004 : 12004)));
    assert.equal(rise.length, fall.length);
    modularWidths[name] = fall.map((tick, index) => (rise[index] - tick + period) % period);
    console.log(name, { stimulusCount: stimulus.length, period, fall, rise,
        modularWidths: modularWidths[name], wrapCountAmbiguous: name.startsWith('stall') });
}
assert.deepEqual(modularWidths, {
    normalQueued: [], normalAsserted: [402], stopQueued: [], stopAsserted: [2168],
    disconnectQueued: [], disconnectAsserted: [2158], stallStaged: [28300],
    stallQueued: [28315], stallAsserted: [1772, 8391]
});

if (process.argv[3]) {
    const bytes = readFileSync(join(process.argv[3], 'capture.json'));
    assert.equal(createHash('sha256').update(bytes).digest('hex'),
        'd3e3acd8d894fdfd3b72006fa0c865dfc2e93e975958e9043473321775372b7f');
    const data = JSON.parse(bytes);
    const points = data.sweep.map(({ requested, acceptedAtUs, samples: [source, rise, fall], status, overcapture, dmaFlags }) => {
        assert.deepEqual([source.length, rise.length, fall.length, status.completedPulses], [1, 1, 1, 1]);
        assert.equal(overcapture | dmaFlags | status.missedDeadlines | status.rejectedPulses, 0);
        assert.equal(acceptedAtUs % 4, 0);
        assert.ok(source[0] < fall[0] && fall[0] < rise[0]);
        return [requested, fall[0] - source[0]];
    });
    assert.equal(points.length, 35);
    const mean = index => points.reduce((total, point) => total + point[index], 0) / points.length;
    const meanX = mean(0), meanY = mean(1);
    const slope = points.reduce((sum, [x, y]) => sum + (x - meanX) * (y - meanY), 0) /
        points.reduce((sum, [x]) => sum + (x - meanX) ** 2, 0);
    const intercept = meanY - slope * meanX;
    const residuals = points.map(([x, y]) => y - (intercept + slope * x));
    console.log('Sweep fit:', { slope, intercept, residuals: [Math.min(...residuals), Math.max(...residuals)],
        rms: Math.sqrt(residuals.reduce((sum, residual) => sum + residual ** 2, 0) / points.length) });
    assert.deepEqual(data.noGrantNoReset.samples.slice(1), [[], []]);
    assert.equal(data.expiry.length, 2);
    for (const { crossing, before, after, status, samples, overcapture, dmaFlags } of data.expiry) {
        assert.equal(after.expiries, before.expiries + 1);
        assert.equal(after.stops, before.stops);
        assert.equal(after.mode, 0);
        assert.equal(status.result >>> 28, crossing ? 4 : 0);
        assert.equal(overcapture | dmaFlags, 0);
        assert.deepEqual(samples.map(channel => channel.length), crossing ? [6, 0, 0] : [6, 1, 1]);
    }
    assert.equal(data.passive.length, 16);
}