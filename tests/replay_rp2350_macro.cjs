'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { createHash } = require('node:crypto');
const { swdTarget } = require('./virtual_swd_target.cjs');
const fixture = require('../host/targets/blue-pill-rp2350a.json');
const usb = require('../tools/cortex-emu/scripts/rp2350-usb-host.js');
const runUsbHost = usb.runUsbHost;

const [elf, rom, symbols, modulePath, scenario = 'normal'] = process.argv.slice(2);
assert.ok(modulePath, 'Usage: node tests/replay_rp2350_macro.cjs ELF ROM ROM_ELF MACRO [SCENARIO]');
const parameters = { normal: 10, staged: 4, queued: 5, asserted: 6, expiry: 10, crossing: 15 };
assert.ok(Object.hasOwn(parameters, scenario), scenario);
const candidate = readFileSync(modulePath);
for (const [path, digest] of [
    [elf, 'f3504547ec8b5fd6ff6739cfedb5ec5af6af91e5fa9bb0ff8915910e70934b6a'],
    [rom, '196c503fbb17b2ad21a1f496574786af698f9376af9a5f79e5e75293c9e12191'],
    [symbols, '2e6c18e80a970f920e318282d4764efed25b6d5311c96f8b6b0129608b2bf2c5'],
    [modulePath, '5413fde79cda63779fdfb9ac6d74013bfa3c947d10badce09de0a5a547c7d1dd']
]) {
    assert.equal(createHash('sha256').update(readFileSync(path)).digest('hex'), digest, path);
}

usb.runUsbHost = options => {
    const read = address => options.emu.cortex_emu_read32(options.handle, address) >>> 0;
    const status = pin => read(0x40028000 + 8 * pin);
    const dataPin = fixture.pins.swdio.probe, clockPin = fixture.pins.swclk.probe;
    const inputPin = fixture.pins.D8.probe, outputPin = fixture.pins.D10.probe;
    const mask = 1 << outputPin;
    const registers = new Map([[0xe0042000, 0x20036410], [0x40010818, 0x10400], [0x40010c18, 0],
        [0x40010800, 0x44444444], [0x40010804, 0x4444484a], [0x40010c00, 0x44444444],
        [0x40010c04, 0x44444444], [0x40022010, 0x80]]);
    const target = swdTarget({ idcode: 0x1ba01477, apId: 0x14770011, read32: address => registers.get(address) });
    let wire = null, previousClock = false, connected = false, peer = null, stimulus = false;
    let timeline = null, previous = '', previousEvent = null;
    const time = () => read(0x400b0028);
    const updateDrive = () => options.emu.cortex_emu_set_rp2350_gpio_drive(options.handle,
        mask | (1 << inputPin) | (peer === null ? 0 : 1 << dataPin),
        mask | (stimulus ? 1 << inputPin : 0) | (peer ? 1 << dataPin : 0));
    const step = label => {
        options.step(label);
        if (timeline) {
            const ctrl = read(0x40028004 + 8 * outputPin), pad = read(0x40038004 + 4 * outputPin);
            const gpio = status(outputPin), reason = read(0x400d8008);
            const reset = read(0x40020000);
            const output = [0x50200000, 0x50300000, 0x50400000].map((pio, index) =>
                reset & (1 << (11 + index)) ? null :
                    Number(Boolean(read(pio + 0x3c) & mask)) | (Number(Boolean(read(pio + 0x40) & mask)) << 1));
            const pc = options.emu.cortex_emu_get_rp2350_core_reg(options.handle, 0, 15) >>> 0;
            const event = pc === 0x1000c3f8 ? 'alarm-irq' : pc === 0x1000a76c ? 'cutoff' :
                pc === 0x10000504 ? 'main' : pc === 0x1000d9ac && reason ? 'usb-service' : null;
            const watchdog = Boolean(read(0x400d8000) & 0x40000000);
            const state = JSON.stringify([ctrl, pad, gpio, reason, output, watchdog]);
            if (state !== previous || (event && event !== previousEvent)) {
                timeline.push({ cycles: options.emu.cortex_emu_get_rp2350_time(options.handle), us: time(),
                    ctrl, pad, pioValueAndDirection: output, oe: Boolean(gpio & 0x2000),
                    padDrive: !(pad & 0x180) && Boolean(gpio & 0x2000), padSample: Boolean(gpio & 0x20000),
                    reason, watchdog, event });
                previous = state;
            }
            previousEvent = event;
        }
        if (!connected) return;
        const clock = Boolean(status(clockPin) & 0x200);
        if (clock && !previousClock) {
            const data = status(dataPin), drive = Boolean(data & 0x2000);
            const bit = Number(Boolean(data & 0x20000));
            if (wire) wire.push({ drive, bit });
            peer = target.edge(drive, drive ? Number(Boolean(data & 0x200)) : bit);
            updateDrive();
        }
        previousClock = clock;
    };
    const advance = (duration, stop = () => false) => {
        const start = time();
        while (!stop() && ((time() - start) >>> 0) < duration) step(scenario);
    };
    updateDrive();
    return runUsbHost({ ...options, step, onHealthy: async probe => {
    const { SwdMemory } = await import('../host/src/swd.js');
    assert.equal((await probe.system.info()).buildId, 'aea81a9b7aec1f5202c8e14a');
    const lease = Buffer.alloc(4);
    lease.writeUInt32LE(30000);
    await probe.request(0x0400, lease);
    try {
        await probe.macros.load(candidate);
        assert.equal((await probe.macros.inspect()).module.outputEndpoint, 'output');
        console.log('Exact macro committed inactive through Master');
    } finally {
        await probe.safety.release();
    }
    const memory = new SwdMemory(probe);
    const request = probe.request.bind(probe);
    let first = true;
    probe.request = async (command, payload, config) => {
        if (command === 0x0400 && (scenario === 'expiry' || scenario === 'crossing')) {
            payload = Buffer.from(payload);
            payload.writeUInt32LE(250);
        }
        if (command === 0x0402 && first) {
            wire = [];
            previousClock = Boolean(status(clockPin) & 0x200);
        }
        const reply = await request(command, payload, config);
        if (command === 0x0402 && first) {
            first = false;
            const turnaround = wire.findIndex(edge => !edge.drive);
            const header = wire.slice(turnaround - 8, turnaround).map(edge => edge.bit).join('');
            const sampled = wire.slice(turnaround, turnaround + 4).map(edge => edge.bit).join('');
            console.log('First SWD transfer:', JSON.stringify({ request: payload.toString('hex'),
                wireRequest: '0xa5', expected: '007714a01b', observed: reply.toString('hex'),
                headerLsbFirst: header, turnaroundAndAckLsbFirst: sampled }));
            wire = null;
        }
        return reply;
    };
    connected = true;
    try {
        await memory.open({ halfPeriodUs: 1 });
        assert.equal(await memory.read32(0xe0042000), 0x20036410);
    } catch (error) {
        throw new Error(`Virtual Profile A SWD receiver preflight: ${error.message}`, { cause: error });
    }
    console.log(`Virtual SWD receiver preflight passed (${target.transfers.length} transactions)`);
    const settings = { input: { name: 'input', pin: fixture.pins.D8.probe },
        output: { name: 'output', pin: outputPin, openDrain: true }, durationMs: scenario === 'crossing' ? 10 : 100,
        parameter: parameters[scenario] };
    const mustDeny = () => assert.rejects(probe.macros.startTimed(settings), error => {
        if (error.status !== 4) throw new Error(`${error.message}; SWD tail ${JSON.stringify(target.transfers.slice(-4))}`);
        return true;
    });
    registers.set(0x40010804, 0x4444424a);
    await mustDeny();
    registers.set(0x40010804, 0x4444484a);
    registers.set(0x40022010, 0);
    await mustDeny();
    registers.set(0x40022010, 0x80);
    console.log('Production dispatcher denied incompatible receiver and unlocked flash');
    if (scenario === 'crossing') await probe.safety.keepalive();
    timeline = [];
    const id = await probe.macros.startTimed(settings);
    console.log('Production dispatcher accepted locked digital receiver and locked flash:', id);
    advance(scenario === 'crossing' ? 3000 : 100);
    stimulus = true;
    updateDrive();
    if (scenario === 'asserted') {
        advance(1000);
        assert.ok(status(outputPin) & 0x2000);
        stimulus = false;
        updateDrive();
    }
    const stalls = ['staged', 'queued', 'asserted'].includes(scenario);
    try {
        advance(stalls ? 25000 : 1000, () => stalls && read(0x400d8008) !== 0);
        if (stalls) {
            assert.equal(read(0x400d8008), 1);
            for (let instruction = 0; instruction < 1000000 && !timeline.some(entry => entry.event === 'usb-service'); ++instruction)
                step('post-watchdog boot');
            const cutoff = timeline.findIndex(entry => entry.event === 'cutoff');
            assert.ok(cutoff >= 0);
            const revoke = timeline.findIndex((entry, index) => index > cutoff && ((entry.ctrl >> 14) & 3) === 2);
            assert.ok(revoke > cutoff && timeline.slice(revoke).every(entry => !entry.padDrive));
            assert.ok(timeline.some(entry => entry.event === 'usb-service' && entry.reason === 1));
        } else {
            const result = await probe.macros.poll(id);
            console.log('Macro status:', JSON.stringify(result));
            assert.equal(result.completedPulses, scenario === 'crossing' ? 0 : 1);
            if (scenario === 'crossing') assert.equal(result.rejectedPulses, 1);
            else assert.equal(result.state, 'done');
            if (scenario === 'expiry') {
                advance(255000);
                const diagnostics = await probe.system.diagnostics();
                assert.equal(diagnostics.expiries, 1);
                assert.equal(diagnostics.mode, 0);
            }
            if (scenario !== 'crossing') {
                const assertion = timeline.findIndex(entry => entry.padDrive);
                assert.ok(assertion >= 0);
                const release = timeline.findIndex((entry, index) => index > assertion && !entry.padDrive);
                assert.ok(release > assertion);
                assert.equal(timeline[release].us - timeline[assertion].us, 403);
                assert.ok(timeline.slice(release).every(entry => !entry.padDrive && entry.reason === 0));
            }
        }
        assert.equal(Boolean(status(outputPin) & 0x2000), false);
        assert.equal(timeline.some(entry => entry.padDrive), !['staged', 'queued', 'crossing'].includes(scenario));
    } finally {
        console.log('Timeline:', JSON.stringify({ scenario, entries: timeline }));
    }
    } });
};

process.argv.splice(2, process.argv.length - 2, elf, scenario === 'expiry' ? '100000000' : '12000000', rom, symbols);
process.env.RP2350_USB_HOST = '1';
delete process.env.RP2350_EXPECT_SERVICE;
process.env.RP2350_MASTER_SDK = resolve(__dirname, '../host/src');
require('../tools/cortex-emu/scripts/run-rp2350.js');