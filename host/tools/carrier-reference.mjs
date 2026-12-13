import assert from "node:assert/strict";

export function stm32DeadTicks(dtg) {
    assert.ok(Number.isInteger(dtg) && dtg >= 0 && dtg <= 255);
    if (dtg < 128) return dtg;
    if (dtg < 192) return (64 + (dtg & 63)) * 2;
    return (32 + (dtg & 31)) * (dtg < 224 ? 8 : 16);
}

export function fixtureCarrier(clockHz, requestedHz, alignment, dtg) {
    assert.ok(alignment === "center" || alignment === "edge");
    assert.ok(Number.isInteger(requestedHz) && requestedHz >= 1000 && requestedHz <= 20000);
    const center = alignment === "center";
    const top = Math.round(clockHz / (requestedHz * (center ? 2 : 1))) - Number(!center);
    const period = center ? top * 2 : top + 1;
    return { top, period, center, dtg, deadTicks: stm32DeadTicks(dtg), actualHz: clockHz / period };
}

export function fixtureFrames(carrier, seed) {
    assert.ok(Number.isInteger(seed) && seed >= 0 && seed <= 0xffffffff);
    const initial = [0.27, 0.47, 0.69].map((duty, phase) => duty + ((seed >>> (phase * 5)) & 31) / 1000);
    const swapped = [initial[2], initial[0], initial[1]];
    const origin = (seed % 360) * Math.PI / 180;
    const sweep = Array.from({ length: 24 }, (_, index) => Array.from({ length: 3 }, (_, phase) =>
        0.5 + 0.31 * Math.sin(origin + 2 * Math.PI * (index / 24 - phase / 3))));
    return [initial, initial, swapped, swapped, ...sweep, sweep[0]].map(duties => duties.map(duty =>
        carrier.center ? carrier.top - Math.round(duty * carrier.top) : Math.round(duty * carrier.period)));
}

export function encodeCarrier(carrier, frames) {
    assert.ok(frames.length >= 1 && frames.length <= 32);
    const request = Buffer.alloc(512);
    [0, Number(carrier.center), carrier.top, carrier.dtg, frames.length].forEach((value, index) => request.writeUInt32LE(value, 4 * index));
    frames.forEach((compares, frame) => {
        assert.equal(compares.length, 3);
        compares.forEach((compare, phase) => request.writeUInt16LE(compare, 40 + 6 * frame + 2 * phase));
    });
    return request;
}

export function carrierReference(period, active, dead = 0) {
    assert.ok([period, active, dead].every(Number.isSafeInteger) && period > 0 && period % 2 === 0 &&
        active >= 0 && active <= period && dead >= 0);
    const width = active - active % 2;
    if (width === 0 || width === period) return { width, high: width ? [[0, period]] : [], low: width ? [] : [[0, period]] };
    const start = (period - width) / 2, end = (period + width) / 2;
    const high = dead < width ? [[start + dead, end]] : [];
    const lowStart = end + dead, lowEnd = period + start;
    const low = lowStart >= lowEnd ? [] : lowStart < period ? [[lowStart, period], [0, start]] : [[lowStart - period, start]];
    return { width, high, low };
}

export function classifyCarrier(cycles, { epoch, period, uncertainty = 0 } = {}) {
    if (!Number.isFinite(period) || period <= 0 || !Number.isFinite(uncertainty) || uncertainty < 0) return "indeterminate";
    const phaseOf = tick => ((tick % period) + period) % period;
    const phases = cycles.map(({ rise, fall }) => ({ start: phaseOf(rise - (epoch ?? 0)), width: fall - rise }));
    const usable = phases.filter(pulse => pulse.width > 2 * uncertainty && pulse.width < period - 2 * uncertainty);
    if (!usable.length) return "indeterminate";
    const distance = (phase, expected) => Math.min(Math.abs(phase - expected), period - Math.abs(phase - expected));
    if (!Number.isFinite(epoch)) {
        const widths = usable.map(pulse => pulse.width);
        if (Math.max(...widths) - Math.min(...widths) <= 4 * uncertainty) return "indeterminate";
        const start = usable[0].start, midpoint = phaseOf(start + usable[0].width / 2);
        const edge = usable.every(pulse => distance(pulse.start, start) <= 2 * uncertainty);
        const center = usable.every(pulse => distance(phaseOf(pulse.start + pulse.width / 2), midpoint) <= 2 * uncertainty);
        return center === edge ? "indeterminate" : center ? "center" : "edge";
    }
    const center = usable.every(({ start, width }) => distance(start, (period - width) / 2) <= uncertainty);
    const edge = usable.every(({ start }) => distance(start, 0) <= uncertainty);
    return center === edge ? "indeterminate" : center ? "center" : "edge";
}

export function carrierCapturePlan(fixture, capacityWords, { hz, durationUs, trigger = "U_H" }) {
    const signals = fixture.lines.filter(line => line.probe !== null);
    const pins = signals.map(line => line.probe);
    const start = signals.find(line => line.signal === trigger);
    assert.ok(start && Number.isInteger(hz) && hz >= 10000 && hz <= 20000000 &&
        Number.isFinite(durationUs) && durationUs > 0 && Number.isInteger(capacityWords) && capacityWords > 0);
    assert.ok(pins.every(pin => Number.isInteger(pin) && pin >= 0 && pin < 16) && new Set(pins).size === pins.length);
    const width = [1, 2, 4, 8, 16].find(value => pins.every(pin => pin < value));
    const count = Math.ceil(durationUs * hz / 1000000) + 2;
    const capacitySamples = Math.min(65535, capacityWords * (32 / width));
    if (count > capacitySamples) throw new RangeError(`Capture needs ${count} samples; packed capacity is ${capacitySamples}`);
    return { hz, count, width, mask: pins.reduce((mask, pin) => mask | (1 << pin), 0), mode: 1, pin: start.probe };
}

export function synchronousEdges(runs, count, mask) {
    let index = 0, previous;
    const edges = [];
    for (const { length, value } of runs) {
        assert.ok(Number.isInteger(length) && length > 0 && Number.isInteger(value));
        const levels = value & mask;
        const changed = previous === undefined ? 0 : levels ^ previous;
        if (changed) edges.push({ index, changed, levels });
        index += length;
        previous = levels;
    }
    assert.equal(index, count, "Incomplete or overlong bundled capture");
    return edges;
}

export function extendCarrierCapture(frozen, capacityWords, tailSamples) {
    assert.ok(Number.isSafeInteger(tailSamples) && tailSamples >= 0);
    const count = frozen.count + tailSamples;
    const capacity = Math.min(65535, capacityWords * (32 / frozen.width));
    if (count > capacity) throw new RangeError(`Capture needs ${count} samples; packed capacity is ${capacity}`);
    return { ...frozen, count };
}

export function carrierClockDiagnostic(lines, sampleHz, uncertainty, referencePin = 10) {
    const reference = lines.find(line => line.pin === referencePin);
    const paired = line => line.expected.length === line.observed.length &&
        line.expected.every((edge, index) => edge[1] === line.observed[index][1]);
    if (!reference || !paired(reference)) return null;
    const rises = reference.expected.flatMap((edge, index) => edge[1] ? [index] : []);
    if (rises.length < 2) return null;
    const [first, last] = [rises[0], rises.at(-1)];
    const expectedSpan = reference.expected[last][0] - reference.expected[first][0];
    if (!(expectedSpan > 0)) return null;
    const ticksPerSample = 8000000 / sampleHz;
    const scale = (reference.observed[last][0] - reference.observed[first][0]) / expectedSpan;
    const phaseTicks = reference.observed[first][0] - scale * reference.expected[first][0];
    const phaseAtLast = reference.observed[last][0] - reference.expected[last][0] * scale;
    let firstResidual;
    const unpairedPins = [];
    for (const line of lines) {
        if (line.pin === referencePin) continue;
        if (!paired(line)) { unpairedPins.push(line.pin); continue; }
        for (const [index, [expected, rising, frame]] of line.expected.entries()) {
            const observed = line.observed[index][0];
            const residual = observed - expected * scale;
            if (Math.abs(residual) > uncertainty && (!firstResidual || expected < firstResidual.expected)) {
                firstResidual = { pin: line.pin, frame, rising, expected, observed, residual };
            }
        }
    }
    assert.ok(Math.abs(phaseTicks - phaseAtLast) < 1e-6);
    return { referencePin, scale, phaseTicks, scaleSampleBound: ticksPerSample / expectedSpan, ticksPerSample,
        firstResidual: firstResidual ?? null, unpairedPins };
}

export function compareCarrierTiming(vector, runs, count, sampleHz) {
    const { capture, expectedLines, uncertainty, frames } = vector;
    const ticksPerSample = 8000000 / sampleHz;
    const end = capture.count * ticksPerSample;
    const acquisitionEnd = count * ticksPerSample;
    const edges = synchronousEdges(runs, count, capture.mask);
    const visible = tick => tick > uncertainty && tick < end - uncertainty;
    const acquired = tick => tick > uncertainty && tick < acquisitionEnd - uncertainty;
    const lines = expectedLines.map(({ pin, edges: expected }) => ({ pin,
        expected: expected.map(([tick, level], index) => [tick, level, Math.floor(index / 2)]).filter(([tick]) => visible(tick)),
        observed: edges.filter(edge => edge.changed & (1 << pin))
            .map(edge => [edge.index * ticksPerSample, Boolean(edge.levels & (1 << pin))]) }));
    const estimateClock = frames.length > 5 || vector.rate === 1000;
    const clock = estimateClock ? carrierClockDiagnostic(lines.map(line => ({ ...line,
        observed: line.observed.filter(([tick]) => visible(tick)) })), sampleHz, uncertainty) : null;
    if (estimateClock && (!clock || Math.abs(clock.scale - 1) + clock.scaleSampleBound > 0.01)) {
        return { verdict: 'inconclusive', reason: 'relative clock reference unavailable or outside 1%', clock };
    }
    const scale = clock?.scale ?? 1;
    const scaleBound = clock?.scaleSampleBound ?? 0;
    if ((count - 1) * ticksPerSample < (end - uncertainty) * (scale + scaleBound)) {
        return { verdict: 'inconclusive', reason: 'capture does not cover scaled comparison window', clock };
    }
    let topology, failure, borderline, maxResidualTicks = 0, checkedEdges = 0;
    const paired = new Map();
    for (const { pin, expected, observed } of lines) {
        const measured = observed.filter(([tick]) => acquired(tick));
        const matches = new Map();
        paired.set(pin, matches);
        for (let index = 0; index < expected.length; ++index) {
            const want = expected[index], got = measured[index];
            if (!got || want[1] !== got[1]) {
                topology ??= { pin, expected: want, observed: got, reason: 'edge topology' };
                break;
            }
            matches.set(want[0], got);
            const residual = Math.abs(got[0] - want[0] * scale);
            const bound = ticksPerSample + Math.abs(want[0]) * scaleBound;
            maxResidualTicks = Math.max(maxResidualTicks, residual);
            ++checkedEdges;
            const detail = { pin, expected: want, observed: got, residual, bound };
            if (residual - bound > uncertainty) failure ??= detail;
            else if (residual + bound > uncertainty) borderline ??= detail;
        }
        const extra = measured[expected.length];
        if (extra && extra[0] / scale < end - uncertainty)
            topology ??= { pin, expected: undefined, observed: extra, reason: 'edge topology' };
    }
    const deadTicks = vector.carrier?.deadTicks;
    const deadTime = [];
    if (!topology && deadTicks && lines.length === 6) {
        for (let leg = 0; leg < 3; ++leg) {
            const high = paired.get(lines[2 * leg].pin), low = paired.get(lines[2 * leg + 1].pin);
            for (const [from, to] of [[high, low], [low, high]]) {
                const intervals = [...from].flatMap(([tick, [observed, rising]]) => {
                    const next = to.get(tick + deadTicks);
                    return !rising && next?.[1] ? [Math.round((next[0] - observed) / ticksPerSample)] : [];
                });
                if (intervals.length) deadTime.push({ leg, from: from === high ? 'high' : 'low',
                    intervals: intervals.length, lowerNs: (Math.min(...intervals) - 1) * 1e9 / sampleHz,
                    upperNs: (Math.max(...intervals) + 1) * 1e9 / sampleHz });
            }
        }
    }
    return { verdict: topology || failure ? 'fail' : borderline || !checkedEdges ? 'inconclusive' : 'pass',
        clock, checkedEdges, maxResidualTicks, firstIssue: topology ?? failure ?? borderline ?? null, deadTime };
}

export function classifyOverlap(runs, pairMask, sampleNs, uncertaintyNs) {
    assert.ok(Number.isFinite(sampleNs) && sampleNs > 0 && Number.isFinite(uncertaintyNs) && uncertaintyNs >= 0);
    let current = 0, longest = 0;
    for (const { length, value } of runs) {
        current = (value & pairMask) === pairMask ? current + length : 0;
        longest = Math.max(longest, current);
    }
    const lowerNs = Math.max(0, (longest - 1) * sampleNs - 2 * uncertaintyNs);
    return { verdict: lowerNs > 0 ? "overlap" : "inconclusive", sampledOverlap: longest, lowerNs };
}