import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { CortexProbe } from "../src/index.js";
import { SwdMemory } from "../src/swd.js";
import { executeAdcSoftwareTrigger } from "../src/experiment.js";
import { stm32f103AdcBackend } from "../src/stm32f103-adc.js";
import { captureResult } from "./capture-check.js";
import { qualifyI2cPullups, verifyTargetCancellation } from "./characterize-safety.js";

const profile = "blackpill-bluepill-profile-a";
const runtimeAddress = 0x20000100;
const slotAddress = runtimeAddress + 24;
const patternAddress = 0x20000400;
const sampleAddress = 0x20000c00;
const sampleHz = 200000;
const captureCount = 4096;
const dwellUs = 180;
const sync = [0x69c3, 0x69c2, 0x69c3];
const endMarker = 0x963c;
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const json = async path => JSON.parse(await readFile(new URL(path, import.meta.url), "utf8"));

function nextRandom(seed) {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return seed >>> 0;
}

export function busPatterns(seed) {
    if (!Number.isInteger(seed) || seed < 1 || seed > 0xffffffff) throw new RangeError("Expected a nonzero uint32 seed");
    const fixed = [0, 0xffff, 0x5555, 0xaaaa];
    for (let bit = 0; bit < 16; ++bit) fixed.push(1 << bit, 0xffff ^ (1 << bit));
    const seen = new Set([...fixed, ...sync, endMarker]);
    const random = [];
    while (random.length < 256) {
        seed = nextRandom(seed);
        const pattern = seed & 0xffff;
        if (!seen.has(pattern)) {
            seen.add(pattern);
            random.push(pattern);
        }
    }
    return { fixed, random };
}

export function checkWaveform(samples, expected, samplesPerPattern) {
    let best;
    for (let edge = 1; edge < samples.length; ++edge) {
        if (samples[edge - 1] !== expected[0] || samples[edge] !== expected[1]) continue;
        const stable = [];
        let failures = 0;
        for (const [index, value] of expected.entries()) {
            const center = edge + (index - 0.5) * samplesPerPattern;
            const first = Math.round(center - samplesPerPattern * 0.13);
            const last = Math.round(center + samplesPerPattern * 0.13);
            if (first < 0 || last >= samples.length) break;
            const window = samples.slice(first, last + 1);
            const observed = samples[Math.round(center)];
            const mismatch = window.find(sample => sample !== value);
            if (mismatch !== undefined) ++failures;
            stable.push({ first, count: window.length, observed, ...(mismatch === undefined ? {} : { mismatch }) });
        }
        if (stable.length !== expected.length) continue;
        if (!best || failures < best.failures) best = { edge, failures, stable };
        if (!failures) break;
    }
    return best ?? { failures: expected.length, reason: "no complete aligned waveform" };
}

async function writeWords(memory, address, words) {
    await memory.setCsw(0x23000052);
    for (let offset = 0; offset < words.length;) {
        const chunkAddress = address + 4 * offset;
        const count = Math.min(14, words.length - offset, (1024 - (chunkAddress & 1023)) / 4);
        await memory.batch([
            { ap: true, read: false, address: 4, value: chunkAddress },
            ...words.slice(offset, offset + count).map(value => ({ ap: true, read: false, address: 12, value })),
            { ap: false, read: true, address: 12 }
        ]);
        offset += count;
    }
}

async function modes(memory) {
    return [
        await memory.read32(0x40010800), await memory.read32(0x40010804),
        await memory.read32(0x40010c00), await memory.read32(0x40010c04)
    ];
}

async function checkInputs(probe, descriptor) {
    for (let channel = 0; channel < 16; ++channel) {
        const { probe: pin } = descriptor.pins[`D${channel}`];
        assert.equal(pin, channel);
        const pad = await probe.gpio.status(pin);
        assert.ok(pad.driver && pad.inputEnabled && !pad.outputEnabled && !pad.padIsolated && !pad.pullUp && !pad.pullDown,
            `GP${pin} is not a leased, unbiased digital input`);
    }
}

function checkTargetInputs(descriptor, config, digital) {
    for (let channel = 0; channel < 16; ++channel) {
        const pin = descriptor.pins[`D${channel}`].target;
        const number = Number(pin.slice(2));
        const bank = (pin[1] === "A" ? 0 : 2) + (number >>> 3);
        const mode = (config[bank] >>> ((number & 7) * 4)) & 15;
        assert.ok(mode === 4 || (!digital && (mode === 0 || mode === 8)), `${pin} is not in the expected input mode`);
    }
}

async function checkIdleQueue(memory) {
    const mailbox = await memory.readMemory(runtimeAddress, 216);
    assert.equal(mailbox.readUInt32LE(0), 0x43505254, "Target runtime is not ready");
    for (let slot = 24; slot < mailbox.length; slot += 48) {
        assert.equal(mailbox.readUInt32LE(slot), mailbox.readUInt32LE(slot + 24), "Target still has pending work");
    }
    return mailbox;
}

async function resetIdle(memory, probe, descriptor) {
    await checkInputs(probe, descriptor);
    checkTargetInputs(descriptor, await modes(memory), false);
    await checkIdleQueue(memory);
    await memory.write32(0xe000ed0c, 0x05fa0004);
    await delay(50);
    assert.equal(await memory.read32(runtimeAddress), 0x43505254, "Target runtime did not return after reset");
    assert.equal(await memory.read32(slotAddress), 0, "Target command queue did not reset");
    assert.equal(await memory.read32(0x40010818), 0);
    assert.equal(await memory.read32(0x40010c18), 0);
    checkTargetInputs(descriptor, await modes(memory), true);
}

function categoryFor(error, fallback) {
    return /\bSWD\b|disconnect|timed out|did not acknowledge|Master protocol/i.test(String(error)) ? "transport" : fallback;
}

async function readResult(memory, sequence) {
    const deadline = performance.now() + 250;
    do {
        const data = await memory.readMemory(slotAddress + 24, 24);
        if (data.readUInt32LE(0) === sequence) {
            return { status: data.readUInt32LE(4), started: data.readUInt32LE(8), ended: data.readUInt32LE(12),
                gpioA: data.readUInt32LE(16), gpioB: data.readUInt32LE(20) };
        }
        await delay(2);
    } while (performance.now() < deadline);
    throw new Error(`Target did not acknowledge sequence ${sequence}`);
}

async function submit(memory, sequence, operation, mask, value, duration) {
    await writeWords(memory, slotAddress + 4, [operation, mask, value, duration, 0]);
    await memory.write32(slotAddress, sequence);
}

async function readCapture(probe) {
    const capture = await captureResult(probe);
    assert.equal(capture.state, "done");
    assert.equal(capture.count, captureCount);
    const runs = [];
    for (let offset = 0; offset < capture.count;) {
        const block = await probe.capture.readRle(offset);
        for (const run of block.runs) {
            const previous = runs.at(-1);
            if (previous?.value === run.value) previous.length += run.length;
            else runs.push({ start: offset, ...run });
            offset += run.length;
        }
        assert.equal(offset, block.nextOffset);
    }
    return { sampleHz: capture.sampleHz, captureArmedUs: capture.armedUs.toString(), runs };
}

async function verifyAsyncStimulus(memory, probe, descriptor, nextSequence, baseline, report) {
    assert.equal((await probe.system.capabilities()).asyncStimulus, true);
    try {
        const sequence = nextSequence();
        await submit(memory, sequence, 4, 0, 0, 0);
        assert.equal((await readResult(memory, sequence)).status, 1);
        assert.deepEqual([await memory.read32(0x40010818), await memory.read32(0x40010c18)], [0x107ff, 0x103c1]);
        for (const mask of [1, 0x003f, 0xffff]) {
            const events = [400, 1200, 800, 1600].map((dwellUs, index) => ({ value: index % 2 ? mask : 0, dwellUs }));
            await probe.capture.start({ hz: sampleHz, count: captureCount, width: 16, mask });
            const id = await probe.stimulus.start({ mask, events, repeat: 2 });
            assert.equal((await probe.stimulus.status(id)).running, true, "USB status did not overlap stimulus");
            await memory.stats();
            await assert.rejects(() => probe.request(0x0402, Buffer.from([0, 1, 0, 0, 0, 0, 0])), { status: 5 });
            assert.equal((await probe.stimulus.status(id)).running, true, "SWD checks did not overlap stimulus");
            const capture = await readCapture(probe);
            assert.deepEqual(await probe.stimulus.status(id), { running: false, result: 0 });
            const widthsUs = capture.runs.slice(1, -1).map(run => ({ value: run.value & mask,
                dwellUs: run.length * 1e6 / capture.sampleHz }));
            const interior = [...events, ...events].slice(1, -1);
            const first = widthsUs.findIndex((run, index) => interior.every((expected, offset) =>
                widthsUs[index + offset]?.value === expected.value &&
                Math.abs(widthsUs[index + offset].dwellUs - expected.dwellUs) <= 2e6 / capture.sampleHz));
            assert.ok(first >= 0, `Missing timed transitions for mask ${mask}: ${JSON.stringify(widthsUs)}`);
            await checkInputs(probe, descriptor);
            assert.deepEqual(await modes(memory), baseline);
            report.cases.push({ suite: "async", mask, id, configured: { events, repeat: 2 }, sampleHz: capture.sampleHz,
                observed: widthsUs.slice(first, first + interior.length), activeUsbStatus: true, swdFenced: true });
        }
        const id = await probe.stimulus.start({ mask: 1, repeat: 2,
            events: [{ value: 1, dwellUs: 2000 }, { value: 0, dwellUs: 2000 }] });
        assert.equal((await probe.stimulus.status(id)).running, true);
        assert.deepEqual(await probe.stimulus.cancel(id), { running: false, result: 4 });
        await checkInputs(probe, descriptor);
        assert.deepEqual(await modes(memory), baseline);
        report.cases.push({ suite: "async", case: "cancel", id, passiveRegisterReadback: true });

        await memory.close();
        let expiryTimestamp;
        const recordExpiry = event => { if (event.kind === 3) expiryTimestamp = event.timestampUs; };
        probe.on("event", recordExpiry);
        try {
            await probe.request(0x0400, Buffer.from([250, 0, 0, 0, 2, 0, 0, 0]));
            await probe.gpio.receive(1);
            await probe.safety.keepalive();
            await delay(244);
            const expiringId = await probe.stimulus.start({ mask: 1, repeat: 2,
                events: [{ value: 1, dwellUs: 2000 }, { value: 0, dwellUs: 2000 }] });
            await delay(15);
            assert.deepEqual(await probe.stimulus.status(expiringId), { running: false, result: 4 });
            assert.equal(typeof expiryTimestamp, "bigint");
            assert.equal((await probe.gpio.status(0)).outputEnabled, false);
            await assert.rejects(() => probe.safety.keepalive(), { status: 4 });
            report.cases.push({ suite: "async", case: "lease-expiry", id: expiringId,
                expiryTimestampUs: expiryTimestamp.toString(), passiveRegisterReadback: true });
        } finally {
            probe.off("event", recordExpiry);
            await memory.close();
            await memory.open({ halfPeriodUs: 2 });
            await probe.gpio.receive(0xffff);
        }
    } finally {
        await delay(25);
        await probe.capture.cancel();
        await resetIdle(memory, probe, descriptor);
    }
}

async function runFrame(memory, probe, sequence, mask, expected, baseline, record) {
    await writeWords(memory, patternAddress, expected);
    await writeWords(memory, slotAddress + 4, [3, mask, expected.length, dwellUs, 0]);
    await probe.capture.start({ hz: sampleHz, count: captureCount, width: 16, mask });
    let target;
    try {
        await memory.write32(slotAddress, sequence);
        target = await readResult(memory, sequence);
        record.target = target;
        assert.deepEqual(await modes(memory), baseline, "Target did not restore GPIO modes");
    } catch (error) {
        try {
            await memory.write32(slotAddress + 20, sequence);
            await delay(125);
            assert.deepEqual(await modes(memory), baseline, "Cleanup failed after cancellation");
        } catch (cleanup) {
            throw new AggregateError([error, cleanup], "Target cleanup could not be verified");
        }
        throw error;
    }
    assert.equal(target.status, 1, `Target fault status ${target.status}`);
    const capture = await readCapture(probe);
    const samples = capture.runs.flatMap(({ length, value }) => Array(length).fill(value));
    record.sampleHz = capture.sampleHz;
    record.captureArmedUs = capture.captureArmedUs;
    record.waveform = checkWaveform(samples, expected, capture.sampleHz * dwellUs / 1e6);
    if (record.waveform.failures) record.longRuns = capture.runs.filter(run => run.length >= 5).slice(0, 100);
    assert.equal(record.waveform.failures, 0, `Unexpected receiver waveform for sequence ${sequence}, mask 0x${mask.toString(16)}`);
}

async function runReverseFrame(memory, probe, sequence, mask, expected, baseline, record) {
    const samplePeriodUs = 25;
    const count = 768;
    await writeWords(memory, slotAddress + 4, [5, 0, count, samplePeriodUs, 0]);
    await memory.write32(slotAddress, sequence);
    await probe.gpio.driveBatch({ mask, dwellUs, values: expected });
    const target = await readResult(memory, sequence);
    record.target = target;
    assert.equal(target.status, 1, `Target sampler fault status ${target.status}`);
    assert.deepEqual(await modes(memory), baseline, "Locked STM32 GPIO modes changed");
    for (let pin = 0; pin < 16; ++pin) {
        if (mask & (1 << pin)) {
            const pad = await probe.gpio.status(pin);
            assert.ok(pad.driver && pad.inputEnabled && !pad.outputEnabled, `GP${pin} not released after drive`);
        }
    }
    const data = await memory.readMemory(sampleAddress, count * 2);
    const samples = Array.from({ length: count }, (_, index) => data.readUInt16LE(index * 2) & mask);
    record.samplePeriodUs = samplePeriodUs;
    record.waveform = checkWaveform(samples, expected, dwellUs / samplePeriodUs);
    if (record.waveform.failures) record.samples = samples;
    assert.equal(record.waveform.failures, 0, `Unexpected target waveform for sequence ${sequence}, mask 0x${mask.toString(16)}`);
}

function bestSequence(items, fits) {
    let best = [], current = [];
    for (const item of items) {
        if (fits(item, current.at(-1))) current.push(item);
        else current = fits(item, undefined) ? [item] : [];
        if (current.length > best.length) best = current.slice();
    }
    return best;
}

async function timerSuite(memory, probe, nextSequence, baseline, report) {
    const clocks = [await memory.read32(0x40021018), await memory.read32(0x4002101c)];
    const maskByTimer = [1 << 8, 1, 1 << 6, 1 << 11];
    for (let timer = 1; timer <= 4; ++timer) {
        const mask = maskByTimer[timer - 1];
        for (const periodUs of [125, 250, 500, 1000]) {
            for (const duty of [25, 50, 75]) {
                const highUs = Math.round(periodUs * duty / 100);
                const sequence = nextSequence();
                const record = { suite: "timers", timer, channel: 1, mask, sequence, periodUs, highUs, holdUs: 8000 };
                report.frames.push(record);
                await probe.capture.start({ hz: sampleHz, count: captureCount, width: 16, mask });
                await submit(memory, sequence, 7, timer, periodUs | (highUs << 16), record.holdUs);
                record.target = await readResult(memory, sequence);
                assert.deepEqual(await modes(memory), baseline, "Timer output pad not restored");
                assert.deepEqual([await memory.read32(0x40021018), await memory.read32(0x4002101c)], clocks, "Timer clock gates not restored");
                assert.equal(record.target.status, 1, `TIM${timer} PWM setup fault`);
                const capture = await readCapture(probe);
                record.sampleHz = capture.sampleHz;
                record.captureArmedUs = capture.captureArmedUs;
                record.runs = capture.runs;
                record.stable = bestSequence(record.runs, run => {
                    const expected = (run.value ? highUs : periodUs - highUs) * capture.sampleHz / 1e6;
                    return Math.abs(run.length - expected) <= Math.max(2, expected * 0.035);
                }).length;
                assert.ok(record.stable >= 10, `TIM${timer} PWM period/duty mismatch: ${periodUs} us, ${duty}%`);
                report.cases.push({ suite: "timers", timer, channel: 1, periodUs, duty });
            }
        }
    }
}

async function extiSuite(memory, probe, nextSequence, baseline, report) {
    const halfPeriodUs = 300;
    const exti = 0x40010400;
    const snapshot = () => memory.readMemory(exti, 24);
    const original = await snapshot();
    for (let channel = 0; channel < 16; ++channel) {
        const mask = 1 << channel;
        for (const edges of [1, 2, 3]) {
            const sequence = nextSequence();
            const values = Array.from({ length: 16 }, (_, index) => index % 2 ? mask : 0);
            const record = { suite: "exti", channel, sequence, edges, halfPeriodUs, values };
            report.frames.push(record);
            await submit(memory, sequence, 6, channel, edges, 19000);
            await probe.gpio.driveBatch({ mask, dwellUs: halfPeriodUs, values });
            record.target = await readResult(memory, sequence);
            assert.deepEqual(await snapshot(), original, "EXTI registers not restored");
            assert.deepEqual(await modes(memory), baseline, "EXTI input modes changed");
            assert.equal(record.target.status, 1, "Target interrupt acquisition failed");
            const header = await memory.readMemory(sampleAddress, 8);
            const count = header.readUInt32LE(0);
            assert.ok(count && count <= 128 && !header.readUInt32LE(4), "Missing or overflowing EXTI results");
            const raw = await memory.readMemory(sampleAddress + 8, 8 * count);
            record.events = Array.from({ length: count }, (_, index) => ({
                ticks: raw.readUInt32LE(index * 8), level: raw.readUInt32LE(index * 8 + 4)
            }));
            const interval = edges === 3 ? halfPeriodUs : 2 * halfPeriodUs;
            const correct = bestSequence(record.events, (event, last) => {
                if (edges !== 3 && event.level !== Number(edges === 1)) return false;
                if (!last) return true;
                const elapsedUs = ((event.ticks - last.ticks) & 0xffffff) / 8;
                return (edges !== 3 || event.level !== last.level) && Math.abs(elapsedUs - interval) < interval * 0.12;
            });
            record.stimulusEvents = correct.length;
            assert.ok(correct.length >= (edges === 3 ? 14 : 7), `EXTI D${channel} edge configuration ${edges} mismatch`);
            report.cases.push({ suite: "exti", channel, edges, stimulusEvents: correct.length });
        }
    }
}

async function dmaSuite(memory, nextSequence, seed, report) {
    const baseline = await memory.read32(0x40021014);
    for (let channel = 1; channel <= 7; ++channel) {
        for (let width = 0; width < 3; ++width) {
            for (let priority = 0; priority < 4; ++priority) {
                seed = nextRandom(seed);
                const count = 17 + (seed % 47);
                const setup = channel | (width << 4) | (priority << 8);
                const sequence = nextSequence();
                const entry = { suite: "dma", mode: "memory-to-memory", channel, widthBytes: 1 << width, priority, count, seed, sequence };
                report.frames.push(entry);
                await submit(memory, sequence, 10, setup, seed, count);
                entry.target = await readResult(memory, sequence);
                assert.equal(await memory.read32(0x40021014), baseline, "DMA clock was not restored");
                assert.equal(entry.target.status, 1, "DMA transfer did not complete");
                const length = count << width;
                const padded = Math.ceil(length / 4) * 4;
                const dest = sampleAddress + 0x400;
                const expected = Buffer.alloc(padded);
                let state = seed;
                for (let offset = 0; offset < padded; offset += 4) {
                    state = nextRandom(state);
                    expected.writeUInt32LE(state, offset);
                }
                expected.fill(0, length);
                const actual = await memory.readMemory(dest, padded + 4);
                const flags = await memory.readMemory(dest + 0x200, 8);
                entry.flags = flags.readUInt32LE(0);
                entry.remaining = flags.readUInt32LE(4);
                entry.destination = actual.toString("base64");
                assert.ok(actual.subarray(0, padded).equals(expected), "DMA copied incorrect bytes or used the wrong width");
                assert.equal(actual.readUInt32LE(padded), 0x5aa5c33c, "DMA wrote past its destination");
                assert.equal(entry.flags & 10, 2);
                assert.equal(entry.remaining, 0);
                report.cases.push({ suite: "dma", channel, widthBytes: entry.widthBytes, priority, count });
            }
        }
    }
}

async function adcSuite(memory, probe, nextSequence, descriptor, report, repeat) {
    const status = await executeAdcSoftwareTrigger(stm32f103AdcBackend(memory));
    assert.equal(status.outcome, "match", `ADC1 software trigger: ${JSON.stringify(status.difference ?? status.reason)}`);
    const clock = await memory.read32(0x40021018);
    const sequence = nextSequence();
    await submit(memory, sequence, 8, 0, 0, 0);
    assert.equal((await readResult(memory, sequence)).status, 1, "Target analog input lock failed");
    const analog = await modes(memory);
    assert.equal(analog[0], 0, "PA0-PA7 are not in analog input mode");
    assert.equal(analog[2] & 15, 0, "PB0 is not in analog input mode");
    checkTargetInputs(descriptor, analog, false);
    report.analogReceiverModes = analog;
    const samplePeriodUs = 105, count = 180, stimulusDwellUs = 1200;
    const readSamples = async length => {
        const data = await memory.readMemory(sampleAddress, length * 2);
        return Array.from({ length }, (_, index) => data.readUInt16LE(index * 2));
    };
    for (let run = 0; run < repeat; ++run) {
        for (const adc of [1, 2]) {
            for (let channel = 0; channel <= 8; ++channel) {
                for (let sampleTime = 0; sampleTime < 8; ++sampleTime) {
                    const mask = channel === 8 ? 0x8000 : 1 << channel;
                    const sequence = nextSequence();
                    const stimulus = [0, mask, 0, mask, 0, mask];
                    const entry = { suite: "adc", adc, channel, sampleTime, sequence, samplePeriodUs, stimulusDwellUs, stimulus };
                    report.frames.push(entry);
                    await submit(memory, sequence, 9, ((adc - 1) << 8) | (sampleTime << 5) | channel, count, samplePeriodUs);
                    await probe.gpio.driveBatch({ mask, dwellUs: stimulusDwellUs, values: stimulus });
                    entry.target = await readResult(memory, sequence);
                    assert.equal(entry.target.status, 1, "ADC conversion did not complete");
                    assert.equal(await memory.read32(0x40021018), clock, "ADC clock was not restored");
                    assert.deepEqual(await modes(memory), analog, "Locked analog pin modes changed");
                    const samples = await readSamples(count);
                    const codes = samples.map(code => code < 512 ? 0 : code > 3583 ? mask : -1);
                    entry.waveform = checkWaveform(codes, stimulus, stimulusDwellUs / samplePeriodUs);
                    if (entry.waveform.stable) {
                        entry.rawWindows = entry.waveform.stable.map(({ first, count }) => samples.slice(first, first + count));
                    } else entry.rawSamples = samples;
                    assert.equal(entry.waveform.failures, 0, `ADC${adc} channel ${channel} endpoint code mismatch`);
                    report.cases.push({ suite: "adc", adc, channel, sampleTime });
                }
            }
        }
        for (let sampleTime = 0; sampleTime < 8; ++sampleTime) {
            const sequence = nextSequence(), channel = 17;
            const entry = { suite: "adc", adc: 1, channel, sampleTime, sequence, samplePeriodUs };
            report.frames.push(entry);
            await submit(memory, sequence, 9, (sampleTime << 5) | channel, 8, samplePeriodUs);
            entry.target = await readResult(memory, sequence);
            assert.equal(entry.target.status, 1, "VREFINT conversion did not complete");
            entry.codes = await readSamples(8);
            assert.ok(entry.codes.every(code => code > 0 && code < 4095), "VREFINT returned only an endpoint code");
            report.cases.push({ suite: "adc", adc: 1, channel, sampleTime });
        }
    }
}

function uartBits(value, width, parity, stops) {
    const data = Array.from({ length: width }, (_, index) => (value >>> index) & 1);
    const check = data.reduce((result, bit) => result ^ bit, Number(parity === 2));
    return [0, ...data, ...(parity ? [check] : []), ...Array(stops).fill(1)];
}

async function uartSuite(memory, probe, nextSequence, report, transmit) {
    const clocks = [await memory.read32(0x40021018), await memory.read32(0x4002101c)];
    const baseline = await modes(memory);
    const formats = [
        { long: 0, parity: 0, stops: 1 }, { long: 1, parity: 0, stops: 1 },
        { long: 0, parity: 1, stops: 1 }, { long: 1, parity: 2, stops: 2 }, { long: 0, parity: 0, stops: 2 }
    ];
    for (const number of [0, 1]) {
        const channel = number ? (transmit ? 2 : 3) : (transmit ? 9 : 10);
        const mask = 1 << channel;
        for (const rate of [0, 1, 2]) {
            const bitUs = 52 << rate;
            const cases = !transmit && rate === 1 ? [...formats,
                { ...formats[0], error: "framing" }, { ...formats[2], error: "parity" }] : formats;
            for (const { long, parity, stops, error } of cases) {
                const width = 8 + long - Number(Boolean(parity));
                const value = ((1 << width) - 1) & (number ? 0x1a6 : 0x159);
                const setup = number | (Number(transmit) << 1) | (long << 2) | (parity << 3) | ((stops - 1) << 5) | (rate << 6);
                const bits = uartBits(value, width, parity, stops);
                if (error === "framing") bits[bits.length - 1] = 0;
                if (error === "parity") bits[bits.length - 1 - stops] ^= 1;
                const sequence = nextSequence();
                const entry = { suite: "uart", usart: number + 1, transmit, sequence, channel, bitUs, width, parity, stops, value, bits, error };
                report.frames.push(entry);
                if (transmit) {
                    await writeWords(memory, patternAddress, [value]);
                    await probe.capture.start({ hz: sampleHz, count: captureCount, width: 16, mask });
                }
                await submit(memory, sequence, 12, setup, 1, 19000);
                if (!transmit) {
                    const values = [1, 1, 1, 1, ...bits, 1, 1].map(bit => bit ? mask : 0);
                    await probe.gpio.driveBatch({ mask, dwellUs: bitUs, values });
                }
                entry.target = await readResult(memory, sequence);
                assert.equal(entry.target.status, 1, `USART${number + 1} ${transmit ? "TX" : "RX"} did not complete`);
                assert.deepEqual(await modes(memory), baseline, "USART pin modes not restored");
                assert.deepEqual([await memory.read32(0x40021018), await memory.read32(0x4002101c)], clocks, "USART clock gates not restored");
                const result = await memory.readMemory(sampleAddress, 12);
                assert.equal(result.readUInt32LE(0), 1);
                entry.status = result.readUInt32LE(4);
                if (transmit) {
                    const capture = await readCapture(probe);
                    entry.sampleHz = capture.sampleHz;
                    entry.runs = capture.runs;
                    const samples = capture.runs.flatMap(({ length, value }) => Array(length).fill(value));
                    entry.waveform = checkWaveform(samples, [1, ...bits].map(bit => bit ? mask : 0), capture.sampleHz * bitUs / 1e6);
                    assert.equal(entry.waveform.failures, 0, "Captured USART frame mismatch");
                } else {
                    entry.rx = result.readUInt32LE(8);
                    assert.equal(entry.rx & ((1 << width) - 1), value, "Wrong received USART word");
                    assert.equal(entry.rx >>> 16, error === "parity" ? 1 : error === "framing" ? 2 : 0, "Wrong USART error flags");
                }
                report.cases.push({ suite: "uart", usart: number + 1, transmit, bitUs, width, parity, stops, error });
            }
        }
    }
}

async function spiSuite(memory, probe, nextSequence, seed, report) {
    const baseline = await modes(memory);
    const clocks = await memory.read32(0x40021018);
    const nss = 1 << 4, sck = 1 << 5, mosi = 1 << 7;
    for (let mode = 0; mode < 4; ++mode) {
        for (const width of [8, 16]) {
            for (const lsb of [false, true]) {
                for (let index = 0; index < 3; ++index) {
                    seed = nextRandom(seed);
                    const value = seed & ((1 << width) - 1);
                    const idle = mode & 2 ? sck : 0;
                    const lead = idle ^ sck;
                    const values = [nss | idle, nss | idle];
                    let oldBit = 0;
                    for (let bit = 0; bit < width; ++bit) {
                        const nextBit = (value >>> (lsb ? bit : width - 1 - bit)) & 1 ? mosi : 0;
                        values.push(idle | ((mode & 1) ? oldBit : nextBit), lead | nextBit);
                        oldBit = nextBit;
                    }
                    values.push(idle | oldBit, nss | idle);
                    const sequence = nextSequence();
                    const entry = { suite: "spi", role: "slave-rx", mode, width, lsb, value, sequence, halfPeriodUs: 52, values };
                    report.frames.push(entry);
                    await submit(memory, sequence, 13, mode | (width === 16 ? 4 : 0) | (lsb ? 8 : 0), 0, 19000);
                    await probe.gpio.driveBatch({ mask: nss | sck | mosi, dwellUs: entry.halfPeriodUs, values });
                    entry.target = await readResult(memory, sequence);
                    const result = await memory.readMemory(sampleAddress, 8);
                    entry.rx = result.readUInt32LE(0);
                    entry.status = result.readUInt32LE(4);
                    assert.deepEqual(await modes(memory), baseline, "SPI GPIO modes changed");
                    assert.equal(await memory.read32(0x40021018), clocks, "SPI clock was not restored");
                    assert.equal(entry.target.status, 1, "SPI frame did not complete");
                    assert.equal(entry.rx, value, "Wrong SPI word");
                    report.cases.push({ suite: "spi", mode, width, lsb, value });
                }
            }
        }
    }
}

export function expectedAlu(operation, left, right) {
    let result, carry = true, overflow = false;
    if (operation <= 3) {
        const subtract = operation === 1 || operation === 3;
        const adjust = operation === 2 ? 1n : operation === 3 ? -1n : 0n;
        const unsigned = BigInt(left) + (subtract ? -BigInt(right) : BigInt(right)) + adjust;
        const signed = BigInt(left | 0) + (subtract ? -BigInt(right | 0) : BigInt(right | 0)) + adjust;
        result = Number(BigInt.asUintN(32, unsigned));
        carry = subtract ? unsigned >= 0n : unsigned > 0xffffffffn;
        overflow = signed < -0x80000000n || signed > 0x7fffffffn;
    } else {
        const shift = right & 0xff;
        result = left;
        if (shift && operation === 4) {
            carry = shift <= 32 && ((left >>> (32 - shift)) & 1) !== 0;
            result = shift >= 32 ? 0 : (left << shift) >>> 0;
        } else if (shift && operation === 5) {
            carry = shift <= 32 && ((left >>> (shift - 1)) & 1) !== 0;
            result = shift >= 32 ? 0 : left >>> shift;
        } else if (shift && operation === 6) {
            carry = ((left >>> (Math.min(shift, 32) - 1)) & 1) !== 0;
            result = (left >> Math.min(shift, 31)) >>> 0;
        } else if (shift && operation === 7) {
            const rotation = shift & 31;
            result = rotation ? ((left >>> rotation) | (left << (32 - rotation))) >>> 0 : left;
            carry = result >= 0x80000000;
        }
    }
    const flags = (result >= 0x80000000 ? 0x80000000 : 0) + (!result ? 0x40000000 : 0) +
        (carry ? 0x20000000 : 0) + (overflow ? 0x10000000 : 0);
    return [result, flags];
}

async function cpuSuite(memory, nextSequence, seed, report) {
    const edge = [0, 1, 0x7fffffff, 0x80000000, 0xffffffff];
    const names = ["ADDS", "SUBS", "ADCS", "SBCS", "LSLS", "LSRS", "ASRS", "RORS"];
    for (const [operation, mnemonic] of names.entries()) {
        const operands = operation < 4 ? edge.flatMap(left => edge.map(right => [left, right])) :
            [0, 1, 31, 32, 33, 63, 64, 255, 256].flatMap(right => [0x80000001, 0x7ffffffe].map(left => [left, right]));
        for (let index = 0; index < 32; ++index) {
            const left = seed = nextRandom(seed);
            operands.push([left, seed = nextRandom(seed)]);
        }
        const sequence = nextSequence();
        const entry = { suite: "cpu", operation, mnemonic, sequence, operands };
        report.frames.push(entry);
        await writeWords(memory, patternAddress, operands.flat());
        await submit(memory, sequence, 15, operation, operands.length, 0);
        entry.target = await readResult(memory, sequence);
        assert.equal(entry.target.status, 1, "CPU ALU batch did not complete");
        const data = await memory.readMemory(sampleAddress, operands.length * 8);
        entry.results = data.toString("base64");
        for (const [index, [left, right]] of operands.entries()) {
            assert.deepEqual([data.readUInt32LE(index * 8), data.readUInt32LE(index * 8 + 4)], expectedAlu(operation, left, right),
                `${mnemonic} NZCV/result mismatch for operands ${left}, ${right}`);
        }
        report.cases.push({ suite: "cpu", mnemonic, operandPairs: operands.length });
    }
}

async function systemSuite(memory, nextSequence, report) {
    const clocks = await memory.readMemory(0x40021014, 12);
    for (const periodUs of [100, 250, 500, 1000]) {
        for (const sampleTime of [0, 3, 5, 7]) {
            for (const count of [8, 16]) {
                const sequence = nextSequence();
                const entry = { suite: "system", workload: "TIM3-TRGO-ADC1-VREFINT-DMA1-CH1", periodUs, sampleTime, count, sequence };
                report.frames.push(entry);
                await submit(memory, sequence, 14, periodUs, count, sampleTime);
                entry.target = await readResult(memory, sequence);
                const meta = await memory.readMemory(sampleAddress + 0x100, 12);
                entry.flags = meta.readUInt32LE(0);
                entry.remaining = meta.readUInt32LE(4);
                entry.elapsedTicks = meta.readUInt32LE(8);
                assert.deepEqual(await memory.readMemory(0x40021014, 12), clocks, "Timer/ADC/DMA clocks not restored");
                assert.equal(entry.target.status, 1, "Triggered ADC/DMA sequence did not complete");
                assert.equal(entry.flags & 10, 2);
                assert.equal(entry.remaining, 0);
                const sampleBytes = await memory.readMemory(sampleAddress, count * 2);
                entry.codes = Array.from({ length: count }, (_, index) => sampleBytes.readUInt16LE(index * 2));
                assert.ok(entry.codes.every(code => code > 0 && code < 4095), "Missing timer-triggered ADC conversion");
                assert.ok(Math.abs(entry.elapsedTicks / 8 - count * periodUs) < periodUs, "Timer-triggered transfer ended outside the expected period");
                report.cases.push({ suite: "system", periodUs, sampleTime, count });
            }
        }
    }
}

export async function characterize(options) {
    const started = performance.now();
    const suite = options.suite ?? "all";
    const direction = options.direction ?? "both";
    const seed = Number(options.seed ?? 0x6d2b79f5);
    const repeat = Number(options.repeat ?? 1);
    const available = ["gpio", "timers", "exti", "adc", "dma", "uart", "spi", "cpu", "system", "safety", "async"];
    const unavailable = ["i2c"];
    assert.ok(["all", ...available, ...unavailable].includes(suite), "Unknown characterization suite");
    assert.ok(["forward", "reverse", "both"].includes(direction), "Direction must be forward, reverse, or both");
    assert.ok(Number.isInteger(seed) && seed >= 1 && seed <= 0xffffffff, "Seed must be a nonzero uint32");
    assert.ok(Number.isInteger(repeat) && repeat >= 1 && repeat <= 20, "Repeat must be 1-20");
    const report = { schemaVersion: 1, suite, seed, repeat, recordedAt: new Date().toISOString(),
        profile, direction, dwellUs, cases: [], frames: [], errors: [],
        unsupported: suite === "all" ? unavailable : available.includes(suite) ? [] : [suite],
        electricalTimingCalibrated: false, unrelatedFloatingInputsChecked: false };
    let probe, memory, receiver = false, stage = "prerequisite";
    let testStarted, cleanupStarted;
    try {
        if (suite === "all" || suite === "i2c" || available.includes(suite)) {
            assert.match(options.serial ?? "", /^[0-9a-f]{16}$/i, "Select the connected probe with --serial");
            const descriptor = await json("../targets/blue-pill-rp2350a.json");
            const continuityPath = "evidence/stm32f103/profile-a-series470-20261204.json";
            const wiring = await json(`../../${continuityPath}`);
            const continuity = wiring.subsequentObservations.unpoweredContinuity;
            assert.equal(descriptor.id, profile);
            assert.equal(wiring.wiring.profile, profile);
            assert.equal(continuity.shortsReported, false);
            assert.equal(continuity.dataPaths, 16);
            report.continuity = { file: continuityPath, ...continuity };
            const image = await readFile(new URL("../../targets/stm32f103c8/pinout-observer/.wicro/build/firmware.bin", import.meta.url));
            stage = "transport";
            probe = await CortexProbe.connect({ serial: options.serial });
            memory = new SwdMemory(probe);
            report.probe = { serial: options.serial, ...(await probe.system.info()) };
            const capabilities = await probe.system.capabilities();
            stage = "prerequisite";
            assert.ok(capabilities.gpioReceiveLease && capabilities.captureRle && capabilities.gpioDriveBatch);
            await memory.open({ halfPeriodUs: 2 });
            assert.ok(memory.batchEnabled, "Batched SWD is required");
            report.swdBefore = await memory.stats();
            const readback = await memory.readMemory(0x08000000, image.length);
            assert.ok(image.equals(readback), "Target runtime does not match local image");
            report.targetImage = { sha256: sha256(image), base64: image.toString("base64") };
            const mailbox = await checkIdleQueue(memory);
            assert.deepEqual([0, 4, 8, 12, 16].map(offset => mailbox.readUInt32LE(offset)), [0x43505254, 1, 4, 48, 65534]);
            report.targetResetFlags = mailbox.readUInt32LE(20);
            let sequence = mailbox.readUInt32LE(24);
            await probe.gpio.receive(0xffff);
            receiver = true;
            await checkInputs(probe, descriptor);
            if ((await memory.read32(0x40010818) | await memory.read32(0x40010c18)) & 0x10000) {
                await resetIdle(memory, probe, descriptor);
                report.initialIdleReset = true;
            }
            const baseline = await modes(memory);
            checkTargetInputs(descriptor, baseline, true);
            report.initialModes = baseline;
            stage = "test";
            testStarted = performance.now();
            const nextSequence = () => sequence = ((sequence + 1) >>> 0) || 1;
            if (suite === "async") await verifyAsyncStimulus(memory, probe, descriptor, nextSequence, baseline, report);
            if (suite === "all" || suite === "safety") {
                await verifyTargetCancellation({ memory, probe, baseline, nextSequence, report,
                    verifyReceivers: () => checkInputs(probe, descriptor), readModes: () => modes(memory),
                    submit: (...args) => submit(memory, ...args), readResult: sequence => readResult(memory, sequence),
                    writePatterns: values => writeWords(memory, patternAddress, values),
                    cancel: sequence => memory.write32(slotAddress + 20, sequence), capture: () => readCapture(probe) });
            }
            const { fixed, random } = busPatterns(seed);
            const runTimers = suite === "all" || suite === "timers";
            const runExti = suite === "all" || suite === "exti";
            const runGpio = suite === "all" || suite === "gpio";
            const runUart = suite === "all" || suite === "uart";
            const runSpi = suite === "all" || suite === "spi";
            const attempt = async (label, action) => {
                try { await action(); }
                catch (error) {
                    if (suite !== "all") throw error;
                    await delay(125);
                    await probe.capture.cancel();
                    await checkInputs(probe, descriptor);
                    checkTargetInputs(descriptor, await modes(memory), false);
                    await checkIdleQueue(memory);
                    report.errors.push({ category: categoryFor(error, "test"), suite: label, message: String(error) });
                }
            };
            if (suite === "all" || suite === "cpu") await attempt("cpu", async () => {
                for (let run = 0; run < repeat; ++run) await cpuSuite(memory, nextSequence, seed, report);
            });
            if (suite === "all" || suite === "system") await attempt("system", async () => {
                for (let run = 0; run < repeat; ++run) await systemSuite(memory, nextSequence, report);
            });
            if (suite === "all" || suite === "dma") {
                await attempt("dma", async () => {
                    for (let run = 0; run < repeat; ++run) await dmaSuite(memory, nextSequence, seed, report);
                });
            }
            if (runTimers) {
                await attempt("timers", async () => {
                    assert.ok(!(await memory.read32(0x40010818) & 0x10000) && !(await memory.read32(0x40010c18) & 0x10000),
                        "Reset idle STM32 before timer output tests");
                    for (let run = 0; run < repeat; ++run) await timerSuite(memory, probe, nextSequence, baseline, report);
                });
            }
            if (runUart) await attempt("uart-tx", async () => {
                for (let run = 0; run < repeat; ++run) await uartSuite(memory, probe, nextSequence, report, true);
            });
            const requested = runGpio ? (direction === "both" ? ["forward", "reverse"] : [direction]) : [];
            if (runExti && !requested.includes("reverse")) requested.push("reverse");
            for (const role of requested) {
                const forward = role === "forward";
                const activeDirection = forward ? "STM32-to-RP2350" : "RP2350-to-STM32";
                const locks = [await memory.read32(0x40010818), await memory.read32(0x40010c18)];
                if (forward) {
                    assert.ok(locks.every(value => !(value & 0x10000)), "Reset the idle STM32 to unlock inputs before STM32-to-RP2350 testing");
                } else {
                    if (locks.every(value => !(value & 0x10000))) {
                        await assert.rejects(() => probe.gpio.driveBatch({ mask: 1, dwellUs, values: [0, 1] }), { status: 4 });
                        report.unlockedReceiverDriveDenied = true;
                    }
                    await checkInputs(probe, descriptor);
                    const lockSequence = nextSequence();
                    await writeWords(memory, slotAddress + 4, [4, 0, 0, 0, 0]);
                    await memory.write32(slotAddress, lockSequence);
                    assert.equal((await readResult(memory, lockSequence)).status, 1, "Target input lock setup failed");
                    report.verifiedReceiverLocks = [await memory.read32(0x40010818), await memory.read32(0x40010c18)];
                    assert.deepEqual(report.verifiedReceiverLocks, [0x107ff, 0x103c1]);
                    assert.deepEqual(await modes(memory), baseline, "Input modes differ after lock");
                }
                const frame = async (label, mask, expected) => {
                    const entry = { label, direction: activeDirection, sequence: nextSequence(), mask, expected };
                    report.frames.push(entry);
                    await (forward ? runFrame : runReverseFrame)(memory, probe, sequence, mask, expected, baseline, entry);
                };
                const gpioInRole = runGpio && (direction === "both" || direction === role);
                                if (gpioInRole) await attempt(`gpio-${role}`, async () => {
                    for (let run = 0; run < repeat; ++run) {
                        for (let channel = 0; channel < 16; ++channel) {
                            const mask = 1 << channel;
                            await frame(`D${channel}`, mask, [0, mask, 0, mask, 0, mask, 0]);
                            report.cases.push({ run, direction: activeDirection, line: `D${channel}`, low: true, high: true, release: true });
                        }
                        for (const [kind, patterns] of [["fixed", fixed], ["seeded", random]]) {
                            for (let offset = 0; offset < patterns.length; offset += 12) {
                                const values = patterns.slice(offset, offset + 12);
                                await frame(`${kind}-${offset}`, 0xffff, [...sync, ...values, endMarker]);
                            }
                            report.cases.push({ run, direction: activeDirection, kind, patterns: patterns.length });
                        }
                    }
                });
                if (!forward && runExti) {
                    await attempt("exti", async () => {
                        for (let run = 0; run < repeat; ++run) await extiSuite(memory, probe, nextSequence, baseline, report);
                    });
                }
            }
            if (runUart || runSpi) {
                await resetIdle(memory, probe, descriptor);
                const lockSequence = nextSequence();
                await submit(memory, lockSequence, 11, 0, 0, 0);
                assert.equal((await readResult(memory, lockSequence)).status, 1, "Serial receiver lock failed");
                const serialModes = await modes(memory);
                assert.equal((serialModes[0] >>> 12) & 0xff, 0x88);
                assert.equal((serialModes[1] >>> 8) & 15, 8);
                assert.equal((await memory.read32(0x4001080c)) & 0x418, 0x418, "UART RX/NSS pull-ups not selected");
                if (runUart) await attempt("uart-rx", async () => {
                    for (let run = 0; run < repeat; ++run) await uartSuite(memory, probe, nextSequence, report, false);
                });
                if (runSpi) await attempt("spi", async () => {
                    for (let run = 0; run < repeat; ++run) await spiSuite(memory, probe, nextSequence, seed, report);
                });
            }
            if (suite === "all" || suite === "adc") {
                await resetIdle(memory, probe, descriptor);
                try {
                    await adcSuite(memory, probe, nextSequence, descriptor, report, repeat);
                } finally {
                    await delay(25);
                    await resetIdle(memory, probe, descriptor);
                    report.finalIdleReset = true;
                }
            }
            if (suite === "i2c") {
                try {
                    await qualifyI2cPullups({ memory, probe, nextSequence, report, readModes: () => modes(memory),
                        submit: (...args) => submit(memory, ...args), readResult: sequence => readResult(memory, sequence),
                        readSamples: async count => {
                            const bytes = await memory.readMemory(sampleAddress, count * 2);
                            return Array.from({ length: count }, (_, index) => bytes.readUInt16LE(index * 2));
                        } });
                } finally {
                    await resetIdle(memory, probe, descriptor);
                    report.finalIdleReset = true;
                }
            }
        }
    } catch (error) {
        report.errors.push({ category: categoryFor(error, stage), message: String(error) });
    } finally {
        cleanupStarted = performance.now();
        if (receiver) {
            try { await probe.capture.cancel(); } catch (error) { report.errors.push({ category: "cleanup", message: String(error) }); }
            try { await probe.gpio.release(); } catch (error) { report.errors.push({ category: "cleanup", message: String(error) }); }
        }
        if (memory) {
            try { report.swdAfter = await memory.stats(); } catch (error) { report.errors.push({ category: "transport", message: String(error) }); }
            report.swdRecoveries = memory.recoveries;
            report.swdReadRetries = memory.readRetries;
            try { await memory.close(); } catch (error) { report.errors.push({ category: "cleanup", message: String(error) }); }
        }
        if (probe) await probe.close();
    }
    const testMs = testStarted === undefined ? 0 : cleanupStarted - testStarted;
    const distinctFrames = new Set(report.frames.map(frame => JSON.stringify([
        frame.suite ?? frame.direction, frame.label, frame.mask, frame.expected, frame.timer, frame.periodUs, frame.highUs,
        frame.holdUs, frame.channel, frame.edges, frame.adc, frame.sampleTime, frame.widthBytes, frame.priority, frame.count,
        frame.usart, frame.transmit, frame.bitUs, frame.width, frame.parity, frame.stops, frame.error, frame.mode, frame.lsb,
        frame.value, frame.seed, frame.operation, frame.operands
    ]))).size;
    const swdTransfers = report.swdAfter && report.swdBefore ? Object.keys(report.swdAfter).reduce((total, key) =>
        total + ((report.swdAfter[key] - report.swdBefore[key]) >>> 0), 0) : null;
    report.throughput = { setupMs: (testStarted ?? cleanupStarted) - started, testMs, cleanupMs: performance.now() - cleanupStarted,
        distinctFrames, distinctFramesPerSecond: testMs ? distinctFrames * 1000 / testMs : 0,
        swdTransfers, swdTransfersPerFrame: report.frames.length && swdTransfers !== null ? swdTransfers / report.frames.length : null };
    if (report.errors.length || !report.cases.length) process.exitCode = 1;
    const result = JSON.stringify(report, null, options.evidence ? 0 : 2);
    if (options.evidence) await writeFile(options.evidence, `${result}\n`);
    console.log(JSON.stringify({ cases: report.cases, frames: report.frames.length, unsupported: report.unsupported,
        errors: report.errors, throughput: report.throughput, evidence: options.evidence }, null, 2));
}