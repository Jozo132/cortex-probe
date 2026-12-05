import assert from "node:assert/strict";

const uint32 = value => Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
export const experimentVersion = 1;

const adcStatusSteps = ["trigger", "conversion-complete", "data-read", "after-data-read"];
const adcTriggerCount = 10;

export const adc1Publication = {
    id: "adc1-publication-v1",
    capabilities: ["adc1-internal-channel-input", "sram-mailbox"],
    stimulus: { temperature: 701, reference: 1501 },
    cycleLimit: 50000,
    ready: 0x41444331,
    observations: [["boot-marker", 1], ["published-sample", 1501], ["conversion-count", 1]],
};

export const adcSoftwareTrigger = Object.freeze({
    version: experimentVersion,
    requiredCapabilities: Object.freeze(["adc1-regular-software-trigger", "adc1-ordered-status"]),
    initialState: Object.freeze({ peripheral: "adc1", idle: true, reset: true, channel: "internal-reference", sampleCycles: 239.5 }),
    stimulus: Object.freeze({ kind: "software-trigger", count: adcTriggerCount }),
    observations: Object.freeze(["before-first-trigger", ...Array.from({ length: adcTriggerCount }, () => adcStatusSteps).flat()]),
});

export function adcStatusReference(evidence) {
    assert.equal(evidence.samples.length, adcSoftwareTrigger.stimulus.count);
    return [{ event: "before-first-trigger", value: evidence.registers.beforeFirstTrigger },
        ...evidence.samples.flatMap(({ status, data, statusAfterRead }) => [
            { event: "trigger" }, { event: "conversion-complete", value: status },
            { event: "data-read", value: data }, { event: "after-data-read", value: statusAfterRead },
        ])];
}

export function compareAdcStatus(observed, reference) {
    const expectedStates = { "before-first-trigger": "idle", "conversion-complete": "complete", "after-data-read": "consumed" };
    for (let index = 0; index < Math.max(adcSoftwareTrigger.observations.length, observed.length); ++index) {
        const event = adcSoftwareTrigger.observations[index];
        const actual = observed[index];
        const expected = reference ? reference[index] : { event, state: expectedStates[event] };
        if (!event || actual?.event !== event || expected?.event !== event ||
            (expected.value !== undefined && actual.value !== expected.value) ||
            (expected.state !== undefined && actual.state !== expected.state) ||
            (event === "data-read" && !(Number.isInteger(actual.value) && actual.value > 0 && actual.value < 4095))) {
            return { outcome: "mismatch", difference: { index, expected, actual } };
        }
    }
    return { outcome: "match", observationCount: observed.length };
}

export async function executeAdcSoftwareTrigger(backend, reference) {
    const missing = adcSoftwareTrigger.requiredCapabilities.filter(capability => !backend.capabilities.includes(capability));
    if (missing.length) return { outcome: "unsupported", reason: "Missing ADC capabilities", missing };
    const observed = await backend.withAdc(adcSoftwareTrigger.initialState, async adc => {
        const events = [];
        const status = (event, value) => ({ event, value, state: adc.statusState(value) });
        for (const event of adcSoftwareTrigger.observations) {
            switch (event) {
                case "trigger": await adc.trigger(); events.push({ event }); break;
            case "conversion-complete": events.push(status(event, await adc.waitForCompletion())); break;
                case "data-read": events.push({ event, value: await adc.readData() }); break;
            default: events.push(status(event, await adc.readStatus()));
            }
        }
        return events;
    });
    return { ...compareAdcStatus(observed, reference), observed };
}

export function validateExperiment(experiment) {
    assert.equal(experiment.version, experimentVersion);
    const { operation, args, upload = [], result, setup = 0, stimulus, captureTicks = 0 } = experiment;
    assert.ok(uint32(operation) && operation >= 1 && operation <= 15, "Unknown mailbox operation");
    assert.ok(Array.isArray(args) && args.length === 3 && args.every(uint32), "Expected three uint32 arguments");
    assert.ok(Array.isArray(upload) && upload.length <= 512 && upload.every(uint32), "Upload exceeds reserved stimulus SRAM");
    assert.ok(uint32(result.offset) && uint32(result.words) && result.offset + result.words <= 512, "Result outside reserved SRAM");
    assert.ok([0, 4, 8, 11].includes(setup));
    assert.ok(captureTicks === 0 || (uint32(captureTicks) && captureTicks >= 40 && captureTicks <= 1024));
    if (stimulus) {
        assert.ok(uint32(stimulus.mask) && stimulus.mask > 0 && stimulus.mask <= 65535 && setup, "Stimulus needs a locked receiver mask");
        assert.ok(Array.isArray(stimulus.events) && stimulus.events.length >= 1 && stimulus.events.length <= 128);
        let previous = -1;
        for (const event of stimulus.events) {
            assert.ok(Array.isArray(event) && event.length === 2, "Expected tick and pin levels");
            const [tick, pins] = event;
            assert.ok(uint32(tick) && tick > previous && tick < 160000 && uint32(pins) && !(pins & ~stimulus.mask), "Invalid virtual GPIO event");
            previous = tick;
        }
    }
    return experiment;
}

const words = bytes => Array.from({ length: bytes.length / 4 }, (_, index) => bytes.readUInt32LE(4 * index));
const mailbox = (operation, args, offset, count, upload, setup, stimulus, captureTicks) => validateExperiment({ version: experimentVersion,
    operation, args, upload, setup, stimulus, captureTicks, result: { offset, words: count } });
const stimulus = (mask, values, dwellUs) => ({ mask,
    events: values.map((value, index) => [16000 + 8 * index * dwellUs, value]) });

export function definition(frame) {
    if (frame.suite === "cpu") {
        const observed = Buffer.from(frame.results, "base64");
        assert.equal(observed.length, frame.operands.length * 8);
        return { experiment: mailbox(15, [frame.operation, frame.operands.length, 0], 0, observed.length / 4, frame.operands.flat()),
            expected: words(observed), observationCount: frame.operands.length };
    }
    if (frame.suite === "dma") {
        const width = Math.log2(frame.widthBytes);
        const observed = Buffer.from(frame.destination, "base64");
        assert.equal(observed.length, Math.ceil(frame.count * frame.widthBytes / 4) * 4 + 4);
        const setup = frame.channel | (width << 4) | (frame.priority << 8);
        return { experiment: mailbox(10, [setup, frame.seed, frame.count], 256, 130),
            expected: [...words(observed), ...Array(128 - observed.length / 4).fill(null), frame.flags, frame.remaining] };
    }
    if (frame.suite === "system") {
        return { experiment: mailbox(14, [frame.periodUs, frame.count, frame.sampleTime], 0, 67), compare: "system" };
    }
    if (frame.suite === "adc" && frame.channel === 17) {
        return { experiment: mailbox(9, [(frame.sampleTime << 5) | 17, frame.codes.length, frame.samplePeriodUs], 0, frame.codes.length / 2),
            compare: "adc" };
    }
    if (frame.suite === "adc" && frame.channel >= 0 && frame.channel <= 8 && frame.rawWindows) {
        const mask = frame.channel === 8 ? 0x8000 : 1 << frame.channel;
        const config = ((frame.adc - 1) << 8) | (frame.sampleTime << 5) | frame.channel;
        return { experiment: mailbox(9, [config, 180, frame.samplePeriodUs], 0, 90, [], 8,
            stimulus(mask, frame.stimulus, frame.stimulusDwellUs)), compare: "adc-endpoints" };
    }
    if (frame.direction === "RP2350-to-STM32") {
        return { experiment: mailbox(5, [0, 768, frame.samplePeriodUs], 0, 384, [], 4,
            stimulus(frame.mask, frame.expected, 180)), compare: "gpio-rx" };
    }
    if (frame.direction === "STM32-to-RP2350") {
        return { experiment: mailbox(3, [frame.mask, frame.expected.length, 180], 0, 0, frame.expected, 0, undefined, 80), compare: "gpio-tx" };
    }
    if (frame.suite === "timers" && frame.channel === 1) {
        return { experiment: mailbox(7, [frame.timer, frame.periodUs | (frame.highUs << 16), frame.holdUs], 0, 0, [], 0, undefined, 40), compare: "pwm" };
    }
    if (frame.suite === "exti") {
        return { experiment: mailbox(6, [frame.channel, frame.edges, 19000], 0, 258, [], 4,
            stimulus(1 << frame.channel, frame.values, frame.halfPeriodUs)), compare: "exti" };
    }
    if (frame.suite === "spi") {
        const setup = frame.mode | (frame.width === 16 ? 4 : 0) | (frame.lsb ? 8 : 0);
        return { experiment: mailbox(13, [setup, 0, 19000], 0, 2, [], 11,
            stimulus(0xb0, frame.values, frame.halfPeriodUs)), compare: "spi" };
    }
    if (frame.suite === "uart") {
        const rate = Math.log2(frame.bitUs / 52);
        const long = frame.width + Number(Boolean(frame.parity)) - 8;
        const config = (frame.usart - 1) | (frame.transmit ? 2 : 0) | (long << 2) | (frame.parity << 3) | ((frame.stops - 1) << 5) | (rate << 6);
        if (frame.transmit) return { experiment: mailbox(12, [config, 1, 19000], 0, 2, [frame.value], 0, undefined, 40), compare: "uart-tx" };
        const mask = 1 << frame.channel;
        const values = [1, 1, 1, 1, ...frame.bits, 1, 1].map(bit => bit ? mask : 0);
        return { experiment: mailbox(12, [config, 1, 19000], 0, 3, [], 11, stimulus(mask, values, frame.bitUs)), compare: "uart-rx" };
    }
    return { unsupported: "No virtual stimulus/acquisition adapter for this frame" };
}

export function compareExperiment(frame, planned, row) {
    const [, complete, status, , , ...observed] = row;
    if (!complete) return { outcome: "inconclusive", reason: "Emulator fault or virtual cycle budget exceeded" };
    if (status !== frame.target.status) return { outcome: "mismatch", difference: { field: "mailbox status", silicon: frame.target.status, emulator: status } };
    if (planned.expected) {
        const index = planned.expected.findIndex((expected, offset) => expected !== null && expected !== observed[offset]);
        if (index >= 0) return { outcome: "mismatch", difference: { field: `result word ${index}`, silicon: planned.expected[index], emulator: observed[index] } };
        return { outcome: "match", observationCount: planned.observationCount ?? 1 };
    }
    if (planned.compare === "system") {
        const [flags, remaining, ticks] = observed.slice(64);
        const codes = observed.slice(0, frame.count / 2).flatMap(word => [word & 65535, word >>> 16]);
        if ((flags & 10) !== (frame.flags & 10) || remaining !== frame.remaining || codes.some(code => code === 0 || code >= 4095)) {
            return { outcome: "mismatch", difference: { field: "DMA completion or ADC conversion", flags, remaining, codes } };
        }
        const toleranceTicks = 8 * frame.periodUs;
        if (Math.abs(ticks - frame.elapsedTicks) >= toleranceTicks) return { outcome: "mismatch", difference: {
            field: "elapsed ticks", silicon: frame.elapsedTicks, emulator: ticks, toleranceTicks } };
        return { outcome: "match", scope: "pipeline completion and relative timing; no calibrated analog comparison" };
    }
    if (planned.compare === "adc-endpoints") {
        const endpoint = code => code < 512 ? 0 : code > 3583 ? 1 : -1;
        const physical = frame.rawWindows.map(window => window.every(code => endpoint(code) === endpoint(window[0])) ? endpoint(window[0]) : -1);
        const samples = observed.flatMap(word => [endpoint(word & 0xffff), endpoint(word >>> 16)]);
        const step = frame.stimulusDwellUs / frame.samplePeriodUs;
        const matched = physical.length === frame.stimulus.length && physical.every((level, index) => level === Number(!!frame.stimulus[index])) &&
            samples.some((sample, offset) => sample === physical[0] && physical.every((level, index) => {
                const center = offset + Math.round(index * step);
                return samples[center - 1] === level && samples[center] === level && samples[center + 1] === level;
            }));
        return matched ? { outcome: "match", scope: "settled endpoint classes, not analog codes or calibration" } :
            { outcome: "mismatch", difference: { field: "settled ADC endpoint waveform" } };
    }
    if (planned.compare === "uart-tx") {
        const [count, status, released, ...capture] = observed;
        if (count !== 1 || !(status & 64) || (released >>> 16)) {
            return { outcome: "mismatch", difference: { field: "UART completion or release", count, status, released } };
        }
        const mask = 1 << frame.channel;
        const levels = capture.map(word => (word >>> 16) === mask ? Number(!!(word & mask)) : -1);
        const start = levels.findIndex((level, index) => level === 0 && levels[index - 1] === 1);
        const samplesPerBit = frame.bitUs * 8 / planned.experiment.captureTicks;
        const decoded = frame.bits.map((_, index) => levels[start + Math.floor((index + 0.5) * samplesPerBit)]);
        return start >= 0 && frame.bits.every((bit, index) => bit === decoded[index]) ?
            { outcome: "match", scope: "TX data, parity, stop bits, completion and pin release" } :
            { outcome: "mismatch", difference: { field: "UART TX frame", silicon: frame.bits, emulator: decoded } };
    }
    if (planned.compare === "uart-rx" || planned.compare === "spi") {
        const mask = planned.compare === "spi" ? 0xffff : ((1 << frame.width) - 1) | 0xf0000;
        const actual = observed[planned.compare === "spi" ? 0 : 2] & mask;
        return actual === (frame.rx & mask) ? { outcome: "match", scope: "received word and applicable UART error bits" } :
            { outcome: "mismatch", difference: { field: "received word or error bits", silicon: frame.rx & mask, emulator: actual } };
    }
    if (planned.compare === "pwm") {
        const [released, ...samples] = observed;
        if (released >>> 16) return { outcome: "mismatch", difference: { field: "PWM pin not released", emulator: released >>> 16 } };
        const runs = [];
        for (const word of samples) {
            const level = (word >>> 16) === frame.mask ? Number(!!(word & frame.mask)) : -1;
            if (runs.at(-1)?.level === level) runs.at(-1).length++;
            else runs.push({ level, length: 1 });
        }
        let valid = 0, longest = 0;
        const sampleUs = planned.experiment.captureTicks / 8;
        for (const { level, length } of runs) {
            const pulseUs = level ? frame.highUs : frame.periodUs - frame.highUs;
            const expected = pulseUs / sampleUs;
            valid = level >= 0 && Math.abs(length - expected) <= Math.max(2, expected * 0.035) ? valid + 1 : 0;
            longest = Math.max(longest, valid);
        }
        return longest >= 10 && frame.stable >= 10 ? { outcome: "match", scope: "sustained PWM period, duty and release within capture tolerance" } :
            { outcome: "mismatch", difference: { field: "stable PWM run", silicon: frame.stable, emulator: longest } };
    }
    if (planned.compare === "gpio-rx" || planned.compare === "gpio-tx") {
        const transmit = planned.compare === "gpio-tx";
        if (transmit && observed[0] >>> 16) return { outcome: "mismatch", difference: { field: "GPIO not released", emulator: observed[0] >>> 16 } };
        const samples = transmit ? observed.slice(1).map(word => (word >>> 16) === frame.mask ? word & frame.mask : -1) :
            observed.flatMap(word => [word & frame.mask, (word >>> 16) & frame.mask]);
        const step = transmit ? 180 * 8 / planned.experiment.captureTicks : 180 / frame.samplePeriodUs;
        const matched = samples.some((sample, offset) => sample === frame.expected[0] && frame.expected.every((expected, index) => {
            const center = offset + Math.round(index * step);
            return samples[center - 1] === expected && samples[center] === expected && samples[center + 1] === expected;
        }));
        return matched ? { outcome: "match", scope: "settled masked samples, without comparing floating inputs" } :
            { outcome: "mismatch", difference: { field: "settled GPIO waveform" } };
    }
    if (planned.compare === "exti") {
        const [count, overflow] = observed;
        const expected = frame.edges === 3 ? 15 : frame.edges === 1 ? 8 : 7;
        if (overflow || count !== expected) return { outcome: "mismatch", difference: { field: "stimulus edge count", expected, count, overflow } };
        for (let index = 0; index < count; ++index) {
            const tick = observed[2 + 2 * index], level = observed[3 + 2 * index];
            const expectedLevel = frame.edges === 3 ? Number(!(index % 2)) : Number(frame.edges === 1);
            const expectedDelta = 8 * frame.halfPeriodUs * (frame.edges === 3 ? 1 : 2);
            const delta = (tick - observed[2 * index]) & 0xffffff;
            if (level !== expectedLevel || (index && Math.abs(delta - expectedDelta) > expectedDelta * 0.12)) {
                return { outcome: "mismatch", difference: { field: "EXTI order or interval", index, level, delta } };
            }
        }
        return { outcome: "match", scope: "stimulus edges only; excludes undefined release edge" };
    }
    if (planned.compare === "adc") {
        const codes = observed.flatMap(word => [word & 0xffff, word >>> 16]);
        if (codes.some(code => !code || code >= 4095)) return { outcome: "mismatch", difference: { field: "VREFINT conversion out of range", codes } };
        return { outcome: "inconclusive", reason: "No independent virtual VREFINT reference" };
    }
    throw new Error(`Unknown comparison: ${planned.compare}`);
}