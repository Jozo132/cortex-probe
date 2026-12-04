import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

const ticksMask = 0xffffff;

export async function verifyTargetCancellation({ memory, probe, baseline, nextSequence, verifyReceivers,
    readModes, submit, readResult, writePatterns, cancel, capture, report }) {
    const apb2Address = 0x40021018;
    const configAddress = 0x40010804;
    const before = await memory.read32(apb2Address);
    const cases = [
        { name: "timer-pwm", operation: 7, args: [1, 500 | (250 << 16), 19000], channel: 8, clock: 1 << 11 },
        { name: "usart-tx", operation: 12, args: [2 | (2 << 6), 4, 19000], channel: 9, clock: 1 << 14,
            upload: [0x55, 0x55, 0x55, 0x55], busyRegister: 0x40013800, busyMask: 64 }
    ];
    for (const test of cases) {
        await verifyReceivers();
        assert.deepEqual(await readModes(), baseline);
        if (test.upload) await writePatterns(test.upload);
        await probe.capture.start({ hz: 200000, count: 4096, width: 16, mask: 1 << test.channel });
        const sequence = nextSequence();
        await submit(sequence, test.operation, ...test.args);
        let activeMode, activeClock, busy;
        try {
            const deadline = performance.now() + 16;
            do {
                activeMode = ((await memory.read32(configAddress)) >>> ((test.channel - 8) * 4)) & 15;
                activeClock = (await memory.read32(apb2Address)) & test.clock;
                busy = !test.busyRegister || !((await memory.read32(test.busyRegister)) & test.busyMask);
            } while (!(activeMode === 10 && activeClock && busy) && performance.now() < deadline);
            if (!test.busyRegister && activeMode === 10 && activeClock) await delay(2);
        } finally {
            await cancel(sequence);
        }
        const result = await readResult(sequence);
        assert.ok(activeMode === 10 && activeClock && busy, `${test.name} was not observed active`);
        assert.equal(result.status, 3, `${test.name} did not acknowledge cancellation`);
        const elapsedTicks = (result.ended - result.started) & ticksMask;
        assert.ok(elapsedTicks > 0 && elapsedTicks < test.args[2] * 8, `${test.name} cancellation was not early`);
        assert.deepEqual(await readModes(), baseline, `${test.name} left GPIO configured for output`);
        assert.equal(await memory.read32(apb2Address), before, `${test.name} left its clock enabled`);
        const observed = await capture();
        const following = nextSequence();
        await submit(following, 1, 0, 0, 0);
        assert.equal((await readResult(following)).status, 1);
        report.cases.push({ suite: "safety", case: test.name, sequence, activeMode, activeClock, status: result.status,
            elapsedTicks, tickHz: 8000000, captureRuns: observed.runs.length, passive: true, recovered: true });
    }
    const sequence = nextSequence();
    await submit(sequence, 2, 1, 2, 1000);
    const invalid = await readResult(sequence);
    assert.equal(invalid.status, 2, "Target accepted values outside the drive mask");
    assert.deepEqual(await readModes(), baseline);
    report.cases.push({ suite: "safety", case: "invalid-drive-mask", sequence, status: invalid.status, passive: true });
}

export async function qualifyI2cPullups({ memory, probe, nextSequence, readModes, submit, readResult, readSamples, report }) {
    const configAddress = 0x40010c00, inputAddress = 0x40010c08, setAddress = 0x40010c10;
    const targetMask = (1 << 6) | (1 << 7), channelMask = (1 << 11) | (1 << 12);
    const config = await memory.read32(configAddress);
    assert.equal(config >>> 24, 0x44, "I2C pins must start as floating inputs");
    await memory.write32(setAddress, targetMask);
    await memory.write32(configAddress, ((config & 0x00ffffff) | 0x88000000) >>> 0);
    assert.equal((await readModes())[2] >>> 24, 0x88);
    const lock = nextSequence();
    await submit(lock, 11, 0, 0, 0);
    assert.equal((await readResult(lock)).status, 1);
    assert.ok(((await memory.read32(0x40010c18)) & 0x103c1) === 0x103c1);

    const idle = [];
    for (let index = 0; index < 8; ++index) idle.push((await memory.read32(inputAddress)) & targetMask);
    report.cases.push({ suite: "i2c", case: "released-inputs", masks: idle, expected: targetMask,
        outcome: idle.every(value => value === targetMask) ? "pass" : "unsupported" });
    if (idle.some(value => value !== targetMask)) return;

    for (const channel of [11, 12]) {
        const mask = 1 << channel;
        const sequence = nextSequence();
        await submit(sequence, 5, 0, 768, 25);
        await probe.gpio.driveBatch({ mask, dwellUs: 1000, values: [0, 0] });
        const target = await readResult(sequence);
        assert.equal(target.status, 1);
        const samples = await readSamples(768);
        const masked = samples.map(value => value & channelMask);
        const transitions = [];
        for (const value of masked) {
            if (transitions.at(-1)?.value === value) transitions.at(-1).length++;
            else transitions.push({ value, length: 1 });
        }
        const low = transitions.findIndex(run => run.value === (channelMask & ~mask) && run.length >= 40);
        const highBefore = transitions.slice(0, Math.max(low, 0)).some(run => run.value === channelMask && run.length >= 4);
        const highAfter = low >= 0 && transitions.slice(low + 1).some(run => run.value === channelMask && run.length >= 40);
        const released = await probe.gpio.status(channel);
        assert.ok(released.inputEnabled && !released.outputEnabled);
        report.cases.push({ suite: "i2c", case: "drive-low-release", channel, sequence, transitions, samplePeriodUs: 25,
            outcome: highBefore && highAfter ? "pass" : "unsupported" });
    }
}