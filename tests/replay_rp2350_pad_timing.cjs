'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { swdTarget } = require('./virtual_swd_target.cjs');
const fixture = require('../host/targets/blue-pill-rp2350a.json');
const usb = require('../tools/cortex-emu/scripts/rp2350-usb-host.js');
const runUsbHost = usb.runUsbHost;

const [elf, rom, symbols, agentDir, mode, ...extra] = process.argv.slice(2);
assert.ok(elf && rom && symbols && agentDir && (!mode || ['--sweep', '--profile-a-forward', '--profile-a2-forward', '--profile-a-receiver'].includes(mode)) && !extra.length,
    'Usage: node tests/replay_rp2350_pad_timing.cjs ELF ROM ROM_ELF AGENT_DIR [--sweep|--profile-a-forward|--profile-a2-forward|--profile-a-receiver]');
const rates = mode ? [1000, 5000, 10000, 15000, 20000] : [20000];
const physicalForward = mode === '--profile-a-forward';
const a2Forward = mode === '--profile-a2-forward';
const pins = physicalForward ? [8, 7, 9, 15, 10] : [8, 7, 9, 15, 10, 11];
const mask = pins.reduce((value, pin) => value | (1 << pin), 0);

usb.runUsbHost = options => {
    const { emu, handle } = options;
    const read = address => emu.cortex_emu_read32(handle, address) >>> 0;
    const gpio = pin => read(0x40028000 + 8 * pin);
    const time = () => emu.cortex_emu_get_rp2350_time(handle);
    let swdio = fixture.pins.swdio.probe, swclk = fixture.pins.swclk.probe;
    const registers = new Map([[0xe0042000, 0x20036410], [0x40010818, 0x107ff], [0x40010c18, 0x103c1],
        [0x40010800, 0x44444444], [0x40010804, 0x44444444], [0x40010c00, 0x44444444],
        [0x40010c04, 0x44444444], [0x40022010, 0x80]]);
    const target = swdTarget({ idcode: 0x1ba01477, apId: 0x14770011, read32: address => registers.get(address) });
    let swd = false, clockLevel = false, peer = null, inputs = 0, inputMask = 0;
    let trace = null, previous = null, capturePeer = null, advanceSource = null;
    const drive = () => emu.cortex_emu_set_rp2350_gpio_drive(handle,
        inputMask | (peer === null ? 0 : 1 << swdio), inputs | (peer ? 1 << swdio : 0));
    const step = label => {
        options.step(label);
        advanceSource?.(time());
        if (swd) {
            const clock = Boolean(gpio(swclk) & 0x200);
            if (clock && !clockLevel) {
                const data = gpio(swdio), output = Boolean(data & 0x2000);
                peer = target.edge(output, Number(Boolean(data & (output ? 0x200 : 0x20000))));
                drive();
            }
            clockLevel = clock;
        }
        if (trace) {
            let enabled = 0, levels = 0;
            for (const pin of pins) {
                const state = gpio(pin);
                if ((state & 0x2000) && !(read(0x40038004 + 4 * pin) & 0x180)) {
                    enabled |= 1 << pin;
                    if (state & 0x200) levels |= 1 << pin;
                }
            }
            if (!previous || enabled !== previous.enabled || levels !== previous.levels) {
                previous = { cycles: time(), enabled, levels };
                trace.push(previous);
                capturePeer?.edge(previous);
            }
        }
    };
    const advance = (cycles, label) => {
        const end = time() + cycles;
        while (time() < end) step(label);
    };
    return runUsbHost({ ...options, step, onHealthy: async probe => {
        const { SwdMemory } = await import('../host/src/swd.js');
        const { stm32f103c8 } = await import('../host/src/firmware-profile.js');
        const { agentAddresses } = await import('../host/tools/motion-preset-example.mjs');
        const { classifyCarrier, classifyOverlap, encodeCarrier, fixtureCarrier, fixtureFrames, synchronousEdges } =
            await import('../host/tools/carrier-reference.mjs');
        if (mode === '--profile-a-receiver') {
            for (const rate of rates) checkReceiver(rate);
            return;
        }
        function checkReceiver(rate) {
            const receiver = emu.cortex_emu_create();
            assert.ok(receiver && stm32f103c8.configure(emu, receiver));
            try {
                const addresses = agentAddresses(agentDir);
                const image = readFileSync(join(agentDir, 'agent.bin'));
                const padded = Buffer.alloc((image.length + 3) & ~3);
                image.copy(padded);
                const cycles = () => Number(emu.cortex_emu_get_total_cycles(receiver));
                const tick = () => assert.ok(emu.cortex_emu_step(receiver));
                const set = (offset, value) => emu.cortex_emu_write32(receiver, addresses.resultAddress + offset, value);
                const get = offset => emu.cortex_emu_read32(receiver, addresses.resultAddress + offset) >>> 0;
                emu.cortex_emu_load_flash(receiver, 0, addresses.stackPointer);
                emu.cortex_emu_load_flash(receiver, 4, addresses.entryAddress);
                emu.cortex_emu_reset(receiver);
                for (let offset = 0; offset < padded.length; offset += 4) {
                    emu.cortex_emu_write32(receiver, addresses.loadAddress + offset, padded.readUInt32LE(offset));
                }
                emu.cortex_emu_write32(receiver, 0xe000ed08, addresses.vectorAddress);
                emu.cortex_emu_set_reg(receiver, 14, addresses.returnTrapAddress);
                const receiverMask = 0x380;
                const period = Math.round(8000000 / rate), window = Math.floor(1.5 * period);
                [0, 1, receiverMask, 0, receiverMask, 0, window, 0].forEach((word, index) => set(4 * index, word));
                while (!get(32) && !get(0) && cycles() < 20000) tick();
                assert.equal(get(32), 1, `Recorder never became ready: ${get(40)}`);
                const start = cycles() + 100;
                const edge = (offset, levels) => {
                    while (cycles() < start + offset) tick();
                    emu.cortex_emu_set_gpio_input(receiver, 0, levels);
                };
                edge(0, receiverMask);
                edge(period / 2, 0);
                edge(period, receiverMask);
                edge(window - 100, 0);
                while (!get(0) && cycles() < start + window + 2000) tick();
                assert.equal(get(0), addresses.completionValue);
                assert.equal(get(40), 0, 'Recorder fixture status');
                assert.equal(get(56), 0, 'Recorder timer overcaptures');
                const records = Array.from({ length: get(60) }, (_, index) => ({ tick: get(64 + 4 * index),
                    tag: (get(320 + 4 * (index >> 1)) >>> (16 * (index & 1))) & 0xffff }));
                for (const pin of [7, 8, 9]) {
                    const timestamps = records.filter(record => record.tag === (0x8000 | pin)).map(record => record.tick);
                    assert.equal(timestamps.length, 2, `GP${pin}: ${JSON.stringify(records)}`);
                    const spacing = (timestamps[1] - timestamps[0]) >>> 0;
                    assert.ok(Math.abs(spacing - period) <= 8, `${rate} Hz GP${pin}: ${timestamps}`);
                    console.log(`Reverse receiver SRAM image: ${rate} Hz GP${pin} rising CCR spacing ${spacing} ticks`);
                }
            } finally {
                emu.cortex_emu_destroy(receiver);
            }
        }
        if (a2Forward) {
            assert.equal((await probe.system.info()).profile, 'blackpill-connected');
            const capabilities = await probe.system.capabilities();
            for (const name of ['externalDrive', 'gpioDriveBatch', 'asyncStimulus', 'stepDirQuadrature', 'dirPwm', 'halfBridge']) {
                assert.equal(capabilities[name], false, name);
            }
            assert.equal(capabilities.gpioReceiveLease, true);
            assert.equal(capabilities.runtimePinout, true);
            assert.equal(await probe.system.getPinout(), null);
            const { hilLines } = require('../host/targets/profile-a-gpio-af-matrix.json');
            const pads = hilLines.map(line => line.packagePin);
            const original = { name: 'blackpill-bluepill-profile-a', pads };
            await probe.system.setPinout(original);
            assert.deepEqual(await probe.system.getPinout(), original);
            const duplicate = [...pads];
            duplicate[11] = duplicate[10];
            await assert.rejects(probe.system.setPinout({ ...original, pads: duplicate }));
            assert.deepEqual(await probe.system.getPinout(), original);
            const sparse = { name: 'sparse', pads: pads.map((pad, index) => index === 8 ? pad : 0) };
            await probe.system.setPinout(sparse);
            await probe.safety.observe(30000);
            try {
                await assert.rejects(probe.system.setPinout(original));
                assert.deepEqual(await probe.system.getPinout(), sparse);
                await assert.rejects(probe.capture.start({ hz: 100000, count: 32, width: 16, mask: 1, mode: 0 }));
                await assert.rejects(probe.capture.start({ hz: 100000, count: 32, width: 16, mask: 256, mode: 1, pin: 0 }));
            } finally { await probe.safety.release(); }
            assert.equal(capabilities.routedStimulus, true);
            assert.deepEqual(await probe.system.getPinoutRoutes(), { swdio: 16, swclk: 17, outputs: 0 });
            await assert.rejects(probe.system.setPinoutRoutes({ swdio: 8, swclk: 1 }));
            await assert.rejects(probe.system.setPinoutRoutes({ swdio: 0, swclk: 1, outputs: 1 }));
            const routed = { name: 'routed-test', pads: sparse.pads.map((pad, index) => index === 8 ? 19 : pad) };
            await probe.system.setPinout(routed);
            await probe.system.setPinoutRoutes({ swdio: 0, swclk: 1, outputs: 256 });
            assert.deepEqual(await probe.system.getPinoutRoutes(), { swdio: 0, swclk: 1, outputs: 256 });
            await assert.rejects(probe.system.setPinout(original));
            swdio = 0;
            swclk = 1;
            swd = true;
            const memory = new SwdMemory(probe);
            await memory.open({ halfPeriodUs: 1 });
            try {
                assert.equal(await memory.read32(0xe0042000), 0x20036410);
                await probe.gpio.receive(256);
                const limits = await probe.stimulus.limits();
                const sequence = { mask: 256, limits, events: [{ value: 256, dwellTicks: 100 }, { value: 0, dwellTicks: 100 }] };
                trace = [];
                previous = null;
                await assert.rejects(probe.stimulus.startTicks(sequence));
                assert.ok(trace.every(edge => !edge.enabled));
                registers.set(0x40010c18, registers.get(0x40010c18) | 2);
                registers.set(0x40010c00, 0x44444414);
                await assert.rejects(probe.stimulus.startTicks(sequence));
                assert.ok(trace.every(edge => !edge.enabled));
                registers.set(0x40010c00, 0x44444444);
                const id = await probe.stimulus.startTicks(sequence);
                advance(4000, 'finish routed stimulus');
                assert.deepEqual(await probe.stimulus.status(id), { running: false, result: 0 });
                assert.ok(trace.some(edge => edge.enabled === 256 && (edge.levels & 256)));
                assert.equal(trace.at(-1).enabled, 0);
            } finally {
                trace = null;
                await memory.close();
                swd = false;
                peer = null;
                drive();
            }
            for (const pin of [0, 1]) assert.equal((await probe.gpio.status(pin)).outputEnabled, false);
            await probe.system.setPinout(routed);
            assert.deepEqual(await probe.system.getPinoutRoutes(), { swdio: 0, swclk: 1, outputs: 0 });
            await probe.system.setPinoutRoutes({ swdio: 16, swclk: 17 });
            swdio = 16;
            swclk = 17;
            console.log('Runtime routes: remapped SWD and locked PB1 stimulus passed');
            const fixtureA2 = require('../targets/stm32f103c8/sram-agent/carrier-fixture-a2.json');
            const updated = { name: fixtureA2.profile, pads: [...pads] };
            for (const line of fixtureA2.lines) updated.pads[line.probe] = line.packagePin;
            await probe.system.setPinout(updated);
            assert.deepEqual(await probe.system.getPinout(), updated);
            console.log(`Runtime pinout: ${JSON.stringify(updated)}`);
        }
        const limits = a2Forward ? { clockHz: 150000000, clockCyclesPerTick: null } : await probe.stimulus.limits();
        const { clockHz, clockCyclesPerTick } = limits;
        const captureHz = 4000000;
        console.log(`Master pad timing: clk_sys=${clockHz} Hz, PIO tick=${clockCyclesPerTick} cycles, capture request=${captureHz} Hz`);
        await probe.safety.observe(30000);
        try {
            inputMask = mask;
            drive();
            await probe.capture.start({ hz: captureHz, count: 240, mask, width: 16, mode: 1, pin: pins[0] });
            const start = time();
            const changes = [];
            for (const [index, pin] of pins.entries()) {
                const at = start + Math.round(index * clockHz / 200000);
                while (time() < at) step('between input edges');
                changes.push(time());
                inputs ^= 1 << pin;
                drive();
            }
            advance(Math.ceil(clockHz / 10000), 'finish packed capture');
            const status = await probe.capture.status();
            assert.equal(status.state, 'done');
            const { runs, nextOffset } = await probe.capture.readRle(0);
            const edges = synchronousEdges(runs, nextOffset, mask);
            assert.equal(nextOffset, 240);
            assert.equal(runs[0].value & mask, 1 << pins[0]);
            assert.equal(edges.length, pins.length - 1);
            for (const [index, edge] of edges.entries()) {
                assert.equal(edge.changed, 1 << pins[index + 1]);
                const expected = (changes[index + 1] - changes[0]) * status.sampleHz / clockHz;
                assert.ok(Math.abs(edge.index - expected) <= 2,
                    `GP${pins[index + 1]} expected sample ${expected}, observed ${edge.index}`);
            }
            console.log(`RP2350 capture: six-port synthetic pad vector passed at ${status.sampleHz} samples/s`);
            await probe.capture.cancel();
            const pair = (1 << pins[0]) | (1 << pins[1]);
            for (const phase of mode ? [0, 5, 10, 15, 20, 25, 30, 35] : [0, 20]) {
                for (const [hold, expected] of [[12, 'inconclusive'], [300, 'overlap']]) {
                    inputs = 0;
                    drive();
                    await probe.capture.start({ hz: captureHz, count: 48, mask, width: 16, mode: 1, pin: pins[0] });
                    inputs = 1 << pins[0];
                    drive();
                    advance(300 + phase, 'shift fault relative to the sample clock');
                    inputs = pair;
                    drive();
                    advance(hold, 'overlap vector');
                    inputs = 1 << pins[1];
                    drive();
                    advance(3000, 'finish overlap capture');
                    const overlapStatus = await probe.capture.status();
                    assert.equal(overlapStatus.state, 'done');
                    const evidence = classifyOverlap((await probe.capture.readRle(0)).runs, pair,
                        1e9 / overlapStatus.sampleHz, 30);
                    assert.equal(evidence.verdict, expected, `overlap phase=${phase} hold=${hold} cycles`);
                    await probe.capture.cancel();
                }
            }
            await probe.capture.start({ hz: captureHz, count: 32, mask, mode: 4 });
            advance(3000, 'fill RX FIFO with DMA deliberately disabled');
            assert.equal((await probe.capture.status()).state, 'overflow');
            await probe.capture.cancel();
            console.log('RP2350 capture: resolved overlap, inconclusive sub-sample overlap, and RX overflow checks passed');
            const capacity = await probe.capture.limits();
            const addresses = agentAddresses(agentDir);
            const image = readFileSync(join(agentDir, 'agent.bin'));
            const source = emu.cortex_emu_create();
            assert.ok(source && stm32f103c8.configure(emu, source));
            for (const rate of rates) {
                for (const seed of mode ? [42, 2917185653] : [42]) {
                    console.log(`STM32 to RP2350: ${rate} Hz, seed ${seed}, starting ${pins.length}-pad capture`);
                    await checkCapture(source, addresses, image, capacity.capacityWords, rate, seed);
                }
            }
            await checkCapture(source, addresses, image, capacity.capacityWords, 20000, 42, 'edge', 8, true);
            if (mode) {
                await checkCapture(source, addresses, image, capacity.capacityWords, 20000, 42, 'center', 1, true);
                await checkCapture(source, addresses, image, capacity.capacityWords, 20000, 42, 'center', 2, true);
            }
            if (a2Forward) {
                for (const seed of [42, 2917185653]) {
                    await checkCapture(source, addresses, image, capacity.capacityWords, 1000, seed, 'center', 8, true);
                }
            }
            emu.cortex_emu_destroy(source);
        } finally {
            await probe.capture.cancel();
            await probe.safety.release();
            inputs = 0;
            inputMask = 0;
            drive();
        }

        async function checkCapture(source, addresses, image, capacityWords, rate, seed, alignment = 'center', dtg = 8, short = false) {
            const { clockHz: stmClockHz } = stm32f103c8.memory;
            const carrier = fixtureCarrier(stmClockHz, rate, alignment, dtg);
            const vectors = fixtureFrames(carrier, seed);
            const shortSlow = a2Forward && short && rate === 1000;
            const frames = mode && !short ? vectors : vectors.slice(0, shortSlow ? 3 : 5);
            const sampledFrames = frames.length - 1;
            const hz = Math.min(a2Forward && short ? 20000000 : 4000000, shortSlow ?
                Math.floor((capacityWords * 2 - 144) * carrier.actualHz / sampledFrames) :
                Math.floor((capacityWords * 2 - 64) * carrier.actualHz / frames.length));
            const count = Math.ceil(sampledFrames * hz / carrier.actualHz);
            const readStm = address => emu.cortex_emu_read32(source, address) >>> 0;
            const writeStm = (address, value) => emu.cortex_emu_write32(source, address, value);
            const writeBytes = (address, bytes) => {
                const padded = Buffer.alloc((bytes.length + 3) & ~3);
                bytes.copy(padded);
                for (let offset = 0; offset < padded.length; offset += 4) writeStm(address + offset, padded.readUInt32LE(offset));
            };
            const cycle = () => Number(emu.cortex_emu_get_total_cycles(source));
            const mailbox = offset => readStm(addresses.resultAddress + offset);
            const tick = () => assert.ok(emu.cortex_emu_step(source), `F103 halted, PC=${emu.cortex_emu_get_reg(source, 15).toString(16)}`);
            emu.cortex_emu_load_flash(source, 0, addresses.stackPointer);
            emu.cortex_emu_load_flash(source, 4, addresses.entryAddress);
            emu.cortex_emu_reset(source);
            writeBytes(addresses.loadAddress, image);
            writeBytes(addresses.resultAddress, encodeCarrier(carrier, frames));
            writeStm(0xe000ed08, addresses.vectorAddress);
            emu.cortex_emu_set_reg(source, 14, addresses.returnTrapAddress);
            for (let steps = 0; !mailbox(20) && !mailbox(0) && steps < 20000; ++steps) tick();
            assert.equal(mailbox(20), 1, `F103 fixture not ready; status ${mailbox(28)}`);
            inputs = 0;
            drive();
            await probe.capture.start({ hz, count, mask, width: 16, mode: 1, pin: pins[0] });
            const epochRp = time(), epochStm = cycle();
            const ports = [[0, 8], [0, 7], [0, 9], [1, 0], [0, 10], [1, 1]].slice(0, pins.length);
            advanceSource = now => {
                const targetCycle = epochStm + Math.floor((now - epochRp) * stmClockHz / clockHz);
                if (cycle() >= targetCycle || mailbox(0)) return;
                while (cycle() < targetCycle) tick();
                const bank = [emu.cortex_emu_get_gpio_output(source, 0), emu.cortex_emu_get_gpio_output(source, 1)];
                const values = ports.reduce((levels, [port, pin], index) => levels | (((bank[port] >>> pin) & 1) << pins[index]), 0);
                if (values !== inputs) {
                    inputs = values;
                    drive();
                }
            };
            try {
                writeStm(addresses.resultAddress + 24, 1);
                advance(Math.ceil((frames.length + 1) * clockHz / carrier.actualHz), 'run TIM1 and synchronous capture');
                assert.equal(mailbox(0), addresses.completionValue);
                assert.equal(mailbox(28), 0, `F103 carrier status; emitted ${mailbox(36)} of ${frames.length}`);
                assert.equal(mailbox(32), stmClockHz);
                assert.equal(mailbox(36), frames.length);
                const status = await probe.capture.status();
                assert.equal(status.state, 'done');
                const runs = [];
                for (let offset = 0; offset < count;) {
                    const next = await probe.capture.readRle(offset);
                    runs.push(...next.runs);
                    offset = next.nextOffset;
                }
                const edges = synchronousEdges(runs, count, mask);
                const trigger = (carrier.center ? frames[0][0] : 0) + carrier.deadTicks;
                const tickPerSample = stmClockHz / status.sampleHz;
                const uncertainty = 2 * tickPerSample + 6;
                const end = count * tickPerSample;
                const matched = pins.map(() => new Map());
                const expectedLines = [];
                for (const [index, pin] of pins.entries()) {
                    const phase = Math.floor(index / 2);
                    const low = index % 2 !== 0;
                    const expected = frames.flatMap((widths, frame) => {
                        const up = frame * carrier.period + (carrier.center ? widths[phase] : 0);
                        const down = carrier.center ? (frame + 1) * carrier.period - widths[phase] : up + widths[phase];
                        const dead = pins[phase * 2 + 1] === undefined ? 0 : carrier.deadTicks;
                        return low ? [[up, false], [down + dead, true]] : [[up + dead, true], [down, false]];
                    }).map(([tick, level]) => [tick - trigger, level]);
                    expectedLines.push({ pin, edges: expected });
                    const observed = edges.filter(edge => edge.changed & (1 << pin))
                        .map(edge => [edge.index * tickPerSample, Boolean(edge.levels & (1 << pin))]);
                    const within = ([tick]) => tick > uncertainty && tick < end - uncertainty;
                    const visibleExpected = expected.filter(within);
                    const visibleObserved = observed.filter(within);
                    for (let edge = 0; edge < Math.max(visibleExpected.length, visibleObserved.length); ++edge) {
                        const want = visibleExpected[edge], got = visibleObserved[edge];
                        assert.ok(want && got && want[1] === got[1] && Math.abs(want[0] - got[0]) <= uncertainty,
                            `seed=${seed} channel=GP${pin} edge=${edge} expected=${JSON.stringify(want)} observed=${JSON.stringify(got)} (8 MHz ticks)`);
                        matched[index].set(want[0], got[0]);
                    }
                    if (index === 0) {
                        const pulses = visibleObserved.flatMap(([tick, rising], edge) => {
                            const next = visibleObserved[edge + 1];
                            return rising && next && !next[1] ? [{ rise: tick - carrier.deadTicks, fall: next[0] }] : [];
                        });
                        assert.equal(classifyCarrier(pulses, { epoch: -trigger, period: carrier.period, uncertainty }), alignment,
                            `seed=${seed} rate=${rate} DTG=${dtg}: capture alignment control`);
                    }
                }
                const metrics = [];
                for (let leg = 0; leg < 3; ++leg) {
                    const [high, low] = matched.slice(2 * leg, 2 * leg + 2);
                    const overlap = low
                        ? classifyOverlap(runs, (1 << pins[2 * leg]) | (1 << pins[2 * leg + 1]), 1e9 / status.sampleHz, 750)
                        : { verdict: 'unobserved' };
                    assert.notEqual(overlap.verdict, 'overlap', `seed=${seed} leg=${leg}: unintended overlap`);
                    let maxDutyError = 0, maxCenterError = 0, maxPeriodError = 0, complete = 0, previousRise;
                    const deadLowToHigh = [], deadHighToLow = [];
                    for (const [frame, values] of frames.entries()) {
                        const up = frame * carrier.period + (carrier.center ? values[leg] : 0) - trigger;
                        const down = carrier.center ? (frame + 1) * carrier.period - values[leg] - trigger : up + values[leg];
                        const riseExpected = up + (low ? carrier.deadTicks : 0);
                        const rise = high.get(riseExpected), fall = high.get(down);
                        if (rise === undefined || fall === undefined) continue;
                        ++complete;
                        maxDutyError = Math.max(maxDutyError, Math.abs((fall - rise) - (down - riseExpected)) / carrier.period);
                        maxCenterError = Math.max(maxCenterError, Math.abs(rise + fall - riseExpected - down) / 2);
                        if (previousRise) maxPeriodError = Math.max(maxPeriodError, Math.abs(rise - previousRise.observed -
                            (riseExpected - previousRise.expected)));
                        previousRise = { observed: rise, expected: riseExpected };
                        if (low?.has(up)) deadLowToHigh.push(rise - low.get(up));
                        if (low?.has(down + carrier.deadTicks)) deadHighToLow.push(low.get(down + carrier.deadTicks) - fall);
                    }
                    const range = readings => readings.length ? [Math.min(...readings), Math.max(...readings)] : null;
                    metrics.push({ leg, complete, maxDutyError, maxCenterError, maxPeriodError, deadLowToHigh: range(deadLowToHigh),
                        deadHighToLow: range(deadHighToLow), overlap: overlap.verdict });
                }
                console.log(`Emulator ${rate} Hz seed ${seed} ${alignment}: TIM1 ${carrier.period} ticks; ${pins.length}-pad capture ` +
                    `${status.sampleHz} samples/s, ${edges.length} bundled transitions; ${carrier.deadTicks} timer ticks of dead time`);
                console.log(`Capture metrics (8 MHz ticks except duty): ${JSON.stringify(metrics)}`);
                if (physicalForward || a2Forward) console.log(`Frozen forward: ${JSON.stringify({ rate, seed, alignment, carrier, frames,
                    capture: { hz, count, mask, width: 16, mode: 1, pin: pins[0] }, sampleHz: status.sampleHz,
                    uncertainty, expectedLines })}`);
            } finally {
                advanceSource = null;
                await probe.capture.cancel();
            }
        }

        if (physicalForward || a2Forward) return;
        const memory = new SwdMemory(probe);
        swd = true;
        await memory.open({ halfPeriodUs: 1 });
        let stopped = false;
        try {
            assert.equal(await memory.read32(0xe0042000), 0x20036410);
            await probe.gpio.receive(mask);
            const low = (1 << pins[1]) | (1 << pins[3]) | (1 << pins[5]);
            const high = mask ^ low;
            const companion = emu.cortex_emu_create();
            assert.ok(companion && stm32f103c8.configure(emu, companion));
            const stmRead = address => emu.cortex_emu_read32(companion, address) >>> 0;
            const stmWrite = (address, value) => emu.cortex_emu_write32(companion, address, value);
            emu.cortex_emu_load_flash(companion, 0, 0x20005000);
            emu.cortex_emu_load_flash(companion, 4, 0x08000009);
            emu.cortex_emu_load_flash(companion, 8, 0xe7fee7fe);
            emu.cortex_emu_reset(companion);
            const stmClockHz = stm32f103c8.memory.clockHz;
            assert.equal(stmRead(0x40021004) & 0x3ffc, 0, 'STM32 uses HSI with undivided APB clocks');
            const tim1 = 0x40012c00, tim3 = 0x40000400, tim4 = 0x40000800;
            const routes = [
                [0, 8, tim1, 0], [0, 7, tim3, 1], [0, 9, tim1, 1],
                [1, 0, tim3, 2], [0, 10, tim1, 2], [1, 6, tim4, 0],
            ];
            for (const rate of rates) {
                const carrier = fixtureCarrier(clockHz / clockCyclesPerTick, rate, 'center', 0);
                const period = carrier.period;
                const toWidths = rows => rows.map(row => row.map(compare => period - 16 * Math.round(compare / 8)));
                await checkRate(rate, 42, 'simultaneous', [[period / 5, period / 5, period / 5]], false);
                for (const seed of mode ? [42, 2917185653] : [42]) {
                    const vectors = fixtureFrames(carrier, seed);
                    await checkRate(rate, seed, 'swap', toWidths(vectors.slice(0, 4)), false);
                    if (mode) await checkRate(rate, seed, 'modulation',
                        toWidths(vectors.slice(4).filter((_, index) => index % 4 === 0)), seed !== 42);
                }
            }
            emu.cortex_emu_destroy(companion);
            const extremeLegs = [0, 1, 2].map(leg => ({ high: pins[2 * leg], low: pins[2 * leg + 1] }));
            const periodTicks = clockHz / (20000 * clockCyclesPerTick);
            trace = [];
            previous = null;
            for (const width of [1, periodTicks - 1]) {
                await assert.rejects(probe.stimulus.startCenter({ legs: extremeLegs, periodTicks, limits,
                    frames: [[0, periodTicks, width]], deadTicks: 0 }), /minimum/);
            }
            assert.equal(trace.length, 0);
            const extremeId = await probe.stimulus.startCenter({ legs: extremeLegs, periodTicks, limits,
                frames: [7, 8, 15].map(width => [0, periodTicks, width]), deadTicks: 8 });
            advance(clockHz / 5000, 'finish center pulse boundary cases');
            assert.deepEqual(await probe.stimulus.status(extremeId), { running: false, result: 0 });
            const extremes = trace.filter(edge => edge.enabled);
            const fixedMask = pins.slice(0, 4).reduce((value, pin) => value | (1 << pin), 0);
            assert.ok(extremes.every(edge => (edge.levels & fixedMask) === ((1 << pins[1]) | (1 << pins[2]))));
            const pulse = netChanges(extremes, pins[4]);
            assert.equal(pulse.length, 2, 'Only the wider-than-dead-time pulse may survive');
            assert.equal(pulse[0].rising, true);
            const pulseError = pulse[1].cycles - pulse[0].cycles - 7 * clockCyclesPerTick;
            assert.ok(Math.abs(pulseError) <= 4, `Expected 7 tick minimum pulse, observed ${pulseError} cycle error`);
            console.log('RP2350 boundary output: static extremes and dead-time suppression passed; one-tick dwells rejected before arm');
            trace = [];
            previous = null;
            const queued = Array.from({ length: 20 }, (_, index) => ({ value: index % 2 ? high : low,
                dwellTicks: clockHz / (4000 * clockCyclesPerTick) }));
            const canceledId = await probe.stimulus.startTicks({ mask, limits, events: queued });
            assert.deepEqual(await probe.stimulus.cancel(canceledId), { running: false, result: 4 });
            const afterCancel = trace.length;
            advance(clockHz / 1000, 'check no queued transition after cancel');
            assert.equal(trace.length, afterCancel);
            assert.ok(trace.some(edge => edge.enabled === mask));
            assert.equal(trace.at(-1).enabled, 0);
            trace = null;
            console.log('RP2350 queued cancellation: outputs released and no subsequent queued pad transitions');
            trace = [];
            previous = null;
            await probe.stimulus.startTicks({ mask, limits, events: queued });
            await probe.safety.stop();
            stopped = true;
            const afterStop = trace.length;
            assert.ok(trace.some(edge => edge.enabled === mask));
            assert.equal(trace.at(-1).enabled, 0);
            advance(clockHz / 1000, 'check no queued transition after Master STOP');
            assert.equal(trace.length, afterStop);
            trace = null;
            console.log('RP2350 Master STOP: outputs released and no subsequent queued pad transitions');

            async function checkRate(rate, seed, vector, frames, falling) {
                const context = `rate=${rate} seed=${seed} vector=${vector}`;
                console.log(`RP2350 to STM32: ${context}, starting six-channel replay`);
                const periodTicks = clockHz / (rate * clockCyclesPerTick);
                assert.ok(Number.isInteger(periodTicks));
                const deadTicks = 8;
                const legs = Array.from({ length: 3 }, (_, leg) => ({ high: pins[2 * leg], low: pins[2 * leg + 1] }));
                emu.cortex_emu_reset(companion);
                stmWrite(0x40021018, 0x80c);
                stmWrite(0x4002101c, 6);
                for (const [timer, ccMr1, ccMr2, ccEr] of [[tim1, 0x0101, 1, 0x111], [tim3, 0x0100, 1, 0x110], [tim4, 1, 0, 1]]) {
                    stmWrite(timer + 24, ccMr1);
                    stmWrite(timer + 28, ccMr2);
                    stmWrite(timer + 32, falling ? ccEr * 3 : ccEr);
                    stmWrite(timer + 36, 0xff00);
                    stmWrite(timer, 1);
                }
                const peerEpoch = time();
                const peerCycles = Number(emu.cortex_emu_get_total_cycles(companion));
                const timerEdges = routes.map(() => []);
                capturePeer = { edge({ cycles, levels: values }) {
                    const goal = peerCycles + Math.floor((cycles - peerEpoch) * stmClockHz / clockHz);
                    while (Number(emu.cortex_emu_get_total_cycles(companion)) < goal) {
                        assert.ok(emu.cortex_emu_step(companion), 'STM32 companion halted');
                    }
                    const ports = [0, 0];
                    for (const [index, [port, pin]] of routes.entries()) {
                        if (values & (1 << pins[index])) ports[port] |= 1 << pin;
                    }
                    for (const [port, levelsAtPort] of ports.entries()) emu.cortex_emu_set_gpio_input(companion, port, levelsAtPort);
                    for (const [index, [, , timer, channel]] of routes.entries()) {
                        const flag = 2 << channel;
                        if (stmRead(timer + 16) & flag) {
                            timerEdges[index].push(stmRead(timer + 52 + 4 * channel));
                            stmWrite(timer + 16, (~flag) >>> 0);
                        }
                    }
                } };
                trace = [];
                previous = null;
                const id = await probe.stimulus.startCenter({ legs, periodTicks, frames, deadTicks, limits });
                advance(frames.length * clockHz / rate + clockHz / 10000, 'finish queued PIO output');
                const result = await probe.stimulus.status(id);
                const pads = trace;
                trace = null;
                capturePeer = null;
                assert.deepEqual(result, { running: false, result: 0 });
                const driven = pads.filter(edge => edge.enabled);
                assert.ok(driven.length && driven.every(edge => edge.enabled === mask));
                assert.equal(pads.at(-1).enabled, 0);
                const wholeTicks = periodTicks * frames.length;
                const origin = driven[0].cycles;
                const expectedRelease = origin + wholeTicks * clockCyclesPerTick;
                assert.ok(Math.abs(pads.at(-1).cycles - expectedRelease) <= 4,
                    `${context}: expected passive cycle ${expectedRelease}, observed ${pads.at(-1).cycles}`);
                const stats = [];
                for (const [index, { high: highPin, low: lowPin }] of legs.entries()) {
                    const pair = (1 << highPin) | (1 << lowPin);
                    assert.ok(!driven.some(edge => (edge.levels & pair) === pair), `${context}: overlap on leg ${index}`);
                    const highTimes = netChanges(driven, highPin);
                    const lowTimes = netChanges(driven, lowPin).slice(1);
                    const pairs = [];
                    for (const [frame, widths] of frames.entries()) {
                        const on = frame * periodTicks + Math.floor((periodTicks - widths[index]) / 2);
                        pairs.push([on, on + widths[index]]);
                    }
                    const expectedHigh = pairs.flatMap(([on, off]) => [on + deadTicks, off]);
                    const expectedLow = pairs.flatMap(([on, off]) => [on, off + deadTicks]);
                    score(highPin, expectedHigh, highTimes);
                    score(lowPin, expectedLow, lowTimes);
                    let dutyError = 0, centerError = 0, carrierError = 0, highDeadError = 0, lowDeadError = 0;
                    for (const [frame, width] of frames.entries()) {
                        const [rise, fall] = highTimes.slice(2 * frame, 2 * frame + 2).map(edge => (edge.cycles - origin) / clockCyclesPerTick);
                        const [lowOff, lowOn] = lowTimes.slice(2 * frame, 2 * frame + 2).map(edge => (edge.cycles - origin) / clockCyclesPerTick);
                        dutyError = Math.max(dutyError, Math.abs(fall - rise - (width[index] - deadTicks)) / periodTicks);
                        const expectedCenter = (expectedHigh[2 * frame] + expectedHigh[2 * frame + 1]) / 2;
                        centerError = Math.max(centerError, Math.abs((rise + fall) / 2 - expectedCenter));
                        highDeadError = Math.max(highDeadError, Math.abs(rise - lowOff - deadTicks));
                        lowDeadError = Math.max(lowDeadError, Math.abs(lowOn - fall - deadTicks));
                        if (frame) {
                            const previousRise = (highTimes[2 * frame - 2].cycles - origin) / clockCyclesPerTick;
                            const phaseShift = expectedHigh[2 * frame] - expectedHigh[2 * frame - 2] - periodTicks;
                            carrierError = Math.max(carrierError, Math.abs(rise - previousRise - phaseShift - periodTicks));
                        }
                    }
                    stats.push({ leg: index, dutyError, centerError, carrierError, highDeadError, lowDeadError });
                }
                if (vector === 'simultaneous') {
                    for (const edge of driven) assert.ok([0, low, high].includes(edge.levels), `${context}: split transition`);
                }
                for (const [index, samples] of timerEdges.entries()) {
                    const expectedEdges = netChanges(pads, pins[index]).filter(edge => edge.rising !== falling);
                    assert.equal(samples.length, expectedEdges.length, `${context} GP${pins[index]} CCR edge count`);
                    for (const [edge, value] of samples.entries()) {
                        const expected = (0xff00 + Math.floor((expectedEdges[edge].cycles - peerEpoch) * stmClockHz / clockHz)) & 0xffff;
                        const error = ((value - expected + 0x8000) & 0xffff) - 0x8000;
                        assert.ok(Math.abs(error) <= 3, `${context} GP${pins[index]} CCR expected ${expected}, observed ${value}`);
                    }
                }
                console.log(`Emulator ${context}: ${periodTicks} PIO ticks, ${deadTicks} dead ticks; ` +
                    `six STM32 ${falling ? 'falling' : 'rising'}-edge CCR channels passed; pad errors (ticks except duty): ${JSON.stringify(stats)}`);

                function score(pin, expected, observed) {
                    for (let index = 0; index < Math.max(expected.length, observed.length); ++index) {
                        const want = expected[index], got = observed[index];
                        const at = want === undefined ? undefined : origin + want * clockCyclesPerTick;
                        assert.ok(at !== undefined && got && Math.abs(got.cycles - at) <= 4,
                            `${context} channel=GP${pin} edge=${index} expected=${at} observed=${got?.cycles} (150 MHz cycles)`);
                    }
                }
            }
        } finally {
            if (stopped) await probe.safety.recover();
            else {
                try { await probe.gpio.release(); }
                finally { await probe.safety.release(); }
            }
        }
    } });
};

function netChanges(pads, pin) {
    const bit = 1 << pin;
    let before = false;
    const result = [];
    for (const { cycles, levels } of pads) {
        const rising = Boolean(levels & bit);
        if (rising !== before) result.push({ cycles, rising });
        before = rising;
    }
    return result;
}

process.argv.splice(2, process.argv.length - 2, elf, mode ? '100000000' : '12000000', rom, symbols);
process.env.RP2350_USB_HOST = '1';
process.env.RP2350_MASTER_SDK = resolve(__dirname, '../host/src');
require('../tools/cortex-emu/scripts/run-rp2350.js');