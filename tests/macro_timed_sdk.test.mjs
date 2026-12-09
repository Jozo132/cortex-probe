import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { CortexProbe, ProbeError, executeMatrix, planMatrix } from '../host/src/index.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const flags = ['-mcpu=cortex-m33', '-mthumb', '-mfloat-abi=soft', '-Os', '-ffreestanding',
    '-ffunction-sections', '-fdata-sections', '-nostdlib', '-Ifirmware'];
const run = (executable, args) => execFileSync(executable, args, { cwd: root, encoding: 'utf8' });
const mailbox = 0x20040000;
const responseSize = mailbox + 4;
const mailboxBytes = mailbox + 8;

async function openRunner(image) {
    const wrapper = readFileSync(join(root, 'tools/cortex-emu/wasm/cortex_emu.js'));
    const { default: CortexEmu } = await import(`data:text/javascript;base64,${wrapper.toString('base64')}`);
    const wasm = join(root, 'tools/cortex-emu/wasm/dist/cortex_emu.wasm');
    const emu = await new CortexEmu(wasm).initialize();
    const handle = emu.create();
    assert.ok(handle);
    try {
        assert.equal(emu.configureMemory(handle, CortexEmu.CORE_M33, 0x10000000, 1 << 20, 0x20000000, 512 << 10, 0), 0,
            'Configure Generic Cortex-M33 memory');
        assert.equal(emu.loadElfFlash(handle, readFileSync(image)), 0, 'Load the runner ELF into flash');
        emu.reset(handle);
        let receive;
        return await CortexProbe.connect({ transport: {
            onData: callback => { receive = callback; },
            onDisconnect: () => {},
            write: async data => {
                assert.ok(data.length && data.length <= 4096 - 8);
                assert.equal(emu.read32(handle, mailbox), 0, 'Runner mailbox must be idle');
                assert.equal(emu.read32(handle, responseSize), 0, 'Prior response must be consumed');
                for (const [index, byte] of data.entries()) emu.write8(handle, mailboxBytes + index, byte);
                emu.write32(handle, mailbox, data.length);
                let size = 0;
                for (let slice = 0; slice < 50000 && !size; ++slice) {
                    const priorPc = emu.getReg(handle, 15);
                    if (!emu.run(handle, 100)) break;
                    if (emu.getFaultCount(handle)) throw new Error(`Runner fault after PC 0x${priorPc.toString(16)}, ` +
                        `code 0x${emu.getFaultCode(handle).toString(16)}`);
                    size = emu.read32(handle, responseSize);
                }
                assert.ok(size && size <= 4096 - 8, `Runner did not reply at PC 0x${emu.getReg(handle, 15).toString(16)} ` +
                    `(fault count ${emu.getFaultCount(handle)}, code 0x${emu.getFaultCode(handle).toString(16)})`);
                const reply = Buffer.alloc(size);
                for (let index = 0; index < size; ++index) reply[index] = emu.read8(handle, mailboxBytes + index);
                emu.write32(handle, responseSize, 0);
                receive(reply);
            },
            close: async () => { emu.destroy(handle); }
        } });
    } catch (error) {
        emu.destroy(handle);
        throw error;
    }
}

test('Master loads and executes a separately linked timed Thumb macro', { timeout: 15000 }, async () => {
    const directory = mkdtempSync(join(tmpdir(), 'cortex-probe-macro-test-'));
    try {
        const runner = join(directory, 'runner.elf'), module = join(directory, 'module.elf'), pkg = join(directory, 'module.bin');
        run('arm-none-eabi-gcc', [...flags, '-fno-builtin', '-DPROBE_PROFILE_CONNECTED=1',
            '-DPROBE_PROFILE_NAME="blackpill-bluepill-profile-a"', '-Wl,-T,tests/macro_timed_runner.ld', '-o', runner,
            'tests/macro_timed_runner.c', 'firmware/macro/runtime.c', 'firmware/macro/module.c',
            'firmware/protocol/wire.c', 'firmware/protocol/dispatch.c', 'firmware/board/gpio_lease.c',
            'firmware/resource/manager.c', 'firmware/safety/session.c', 'firmware/scheduler/timing.c', '-lgcc']);
        const probe = await openRunner(runner);
        try {
            const lease = Buffer.alloc(4);
            lease.writeUInt32LE(250);
            await probe.request(0x0400, lease);
            const { loadAddress } = await probe.macros.inspect();
            const base = `0x${loadAddress.toString(16)}`;
            run('arm-none-eabi-gcc', [...flags, `-Wl,-T,firmware/macro/module.ld,--defsym,MACRO_BASE=${base}`,
                '-o', module, 'tests/macro_timed_fixture.c']);
            run(process.execPath, ['host/tools/pack-macro.mjs', module, pkg, base, 'response', '1', 'input', '32', 'output']);
            await probe.macros.load(readFileSync(pkg));
            assert.equal((await probe.macros.inspect()).module.outputEndpoint, 'output');
            const settings = { input: { name: 'input', pin: 1 }, output: { name: 'output', pin: 2 }, durationMs: 100 };
            let cutoffObservation = 0, arms = 0;
            const step = async (now, edge = 0, flags = 0) => {
                const data = Buffer.alloc(9);
                data.writeUInt32LE(now);
                data.writeUInt32LE(edge, 4);
                data[8] = flags;
                const reply = await probe.request(0x06ff, data);
                cutoffObservation = reply[9];
                arms = reply.readUInt32LE(10);
                return { queuedAt: reply.readUInt32LE(0), observers: reply.readUInt32LE(4), asserted: Boolean(reply[8]) };
            };
            await step(10, 0, 2);
            await assert.rejects(probe.macros.startTimed(settings), error => error instanceof ProbeError && error.status === 5);
            const released = { queuedAt: 0, observers: 0, asserted: false };
            assert.deepEqual(await step(10, 0, 4), released);
            const id = await probe.macros.startTimed(settings);
            assert.equal((await step(30, 26, 1)).queuedAt, 76);
            await probe.macros.send(id, 2);
            assert.equal((await step(40, 38, 1)).queuedAt, 76);
            assert.equal((await probe.macros.poll(id)).result, 3);
            await step(160);
            assert.equal((await probe.macros.poll(id)).completedPulses, 1);
            const queued = await step(170, 166, 1);
            assert.equal(queued.queuedAt, 268);
            assert.equal(queued.asserted, false);
            await probe.macros.stop(id);
            assert.deepEqual(await step(269), released);
            const late = await probe.macros.startTimed({ ...settings, parameter: 3 });
            await step(282, 278, 1);
            assert.deepEqual(await probe.macros.poll(late), { state: 'running', result: 2, samplesProcessed: 1,
                missedDeadlines: 1, rejectedPulses: 0, completedPulses: 0 });
            await probe.macros.stop(late);

            const active = await probe.macros.startTimed(settings);
            await step(300, 298, 1);
            assert.equal((await step(349)).asserted, true);
            await probe.macros.stop(active);
            assert.deepEqual(await step(350), released);
            assert.deepEqual(await step(500), released);

            await probe.macros.startTimed(settings);
            await step(520, 518, 1);
            assert.deepEqual(await step(550, 0, 8), released);
            assert.deepEqual(await step(569), released);
            await probe.request(0x0400, lease);
            const timeout = await probe.macros.startTimed(settings);
            await step(100570);
            assert.equal((await probe.macros.poll(timeout)).state, 'timeout');
            assert.deepEqual(await step(250570), released);

            await probe.request(0x0400, lease);
            const openDrain = { ...settings, output: { ...settings.output, openDrain: true } };
            const priorArms = arms;
            const staged = await probe.macros.startTimed({ ...openDrain, parameter: 4 });
            assert.deepEqual(await step(250600, 250598, 1), released);
            assert.equal(cutoffObservation, 1);
            assert.equal(arms, priorArms);
            assert.equal((await probe.macros.poll(staged)).state, 'timeout');

            const queuedStall = await probe.macros.startTimed({ ...openDrain, parameter: 6 });
            assert.equal((await step(250855, 250854, 1)).queuedAt, 251456);
            await probe.macros.send(queuedStall, 5);
            assert.deepEqual(await step(250860), released);
            assert.equal(cutoffObservation, 2);
            assert.equal(arms, priorArms + 1);
            assert.equal((await probe.macros.poll(queuedStall)).state, 'timeout');

            const assertedStall = await probe.macros.startTimed({ ...openDrain, parameter: 7 });
            await probe.macros.send(assertedStall, 2);
            assert.equal((await step(251112, 251110, 1)).queuedAt, 251212);
            assert.equal((await step(251213)).asserted, true);
            await probe.macros.send(assertedStall, 5);
            assert.deepEqual(await step(251214), released);
            assert.equal(cutoffObservation, 3);
            assert.equal(arms, priorArms + 2);
            assert.equal((await probe.macros.poll(assertedStall)).state, 'timeout');

            const fresh = await probe.macros.startTimed({ ...openDrain, parameter: 7 });
            assert.equal((await step(251470, 251468, 1)).queuedAt, 0);
            assert.equal((await probe.macros.poll(fresh)).missedDeadlines, 1);
            assert.equal((await probe.macros.poll(fresh)).result, 2);
            await probe.macros.send(fresh, 8);
            assert.equal((await step(251555, 251553, 1)).queuedAt, 0);
            assert.equal((await probe.macros.poll(fresh)).result, 1);
            await probe.macros.send(fresh, 2);
            assert.equal((await step(251560, 251558, 1)).queuedAt, 251660);
            assert.equal((await step(251661)).asserted, true);
            assert.equal(arms, priorArms + 3);
            await probe.macros.stop(fresh);

            assert.equal((await probe.request(0x06fe, Buffer.of(1)))[0], 0);
            run('arm-none-eabi-gcc', [...flags, `-Wl,-T,firmware/macro/module.ld,--defsym,MACRO_BASE=${base}`,
                '-o', module, 'firmware/macro/examples/signed_step.c']);
            run(process.execPath, ['host/tools/pack-macro.mjs', module, pkg, base, 'step-relay', '1', 'signed-step', '1']);
            await probe.macros.load(readFileSync(pkg));
            for (const direction of [-1, 1]) {
                const reply = await probe.request(0x06fe, Buffer.of(direction > 0 ? 1 : 0));
                assert.equal(reply[0], 1);
                assert.equal(reply.readInt32LE(1), direction);
            }
        } finally {
            await probe.close();
        }
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});

test('Master executes ABI 3 scheduled-output services with bounded callbacks', { timeout: 15000 }, async () => {
    const directory = mkdtempSync(join(tmpdir(), 'cortex-probe-macro-v3-timed-'));
    try {
        const runner = join(directory, 'runner.elf'), module = join(directory, 'module.elf');
        const pkg = join(directory, 'module.bin'), manifest = join(directory, 'manifest.json');
        run('arm-none-eabi-gcc', [...flags, '-fno-builtin', '-DPROBE_PROFILE_CONNECTED=1', '-DPROBE_MACRO_V3_TIMED_OFFLINE_TEST=1',
            '-Wl,-T,tests/macro_timed_runner.ld', '-o', runner, 'tests/macro_timed_runner.c',
            'firmware/macro/runtime.c', 'firmware/macro/module.c', 'firmware/protocol/wire.c',
            'firmware/protocol/dispatch.c', 'firmware/board/gpio_lease.c', 'firmware/resource/manager.c',
            'firmware/safety/session.c', 'firmware/scheduler/timing.c', '-lgcc']);
        const probe = await openRunner(runner);
        try {
            const lease = Buffer.alloc(4);
            lease.writeUInt32LE(250);
            await probe.request(0x0400, lease);
            const capabilities = await probe.macros.capabilitiesV3();
            assert.ok(capabilities.services & 4);
            const base = `0x${capabilities.loadAddress.toString(16)}`;
            run('arm-none-eabi-gcc', [...flags, `-Wl,-T,firmware/macro/module-v3.ld,--defsym,MACRO_BASE=${base}`,
                '-o', module, 'tests/macro_v3_timed_fixture.c']);
            writeFileSync(manifest, JSON.stringify({ name: 'timed', version: 1, capture: 'timed', maxSamples: 4,
                endpoints: ['input', 'output'], parameters: [{ name: 'mode', type: 'u32', min: 0, max: 3 }],
                results: [{ name: 'admission', type: 'u32', min: 0, max: 4 }, { name: 'done', type: 'u32', min: 0, max: 4 }] }));
            run(process.execPath, ['host/tools/pack-macro-v3.mjs', module, pkg, base, manifest]);
            await probe.macros.load(readFileSync(pkg));
            assert.equal((await probe.macros.inspect()).module.capability, 'timed-digital');
            const step = async (now, edge = 0, flags = 0) => {
                const data = Buffer.alloc(9);
                data.writeUInt32LE(now); data.writeUInt32LE(edge, 4); data[8] = flags;
                return probe.request(0x06ff, data);
            };
            const settings = { bindings: { input: 1, output: 2 }, parameters: { mode: 0 }, durationMs: 100, samples: 4 };
            await step(10, 0, 2);
            await assert.rejects(probe.macros.startV3(settings), error => error instanceof ProbeError && error.status === 5);
            await step(10, 0, 4);
            const id = await probe.macros.startV3(settings);
            assert.equal((await step(30, 26, 1)).readUInt32LE(0), 76);
            assert.deepEqual(await probe.macros.resultsV3(id), { admission: 0, done: 0 });
            await step(160);
            assert.deepEqual(await probe.macros.resultsV3(id), { admission: 0, done: 1 });
            await probe.macros.stop(id);
            assert.equal((await step(170)).readUInt32LE(4), 0);
            const late = await probe.macros.startV3({ ...settings, parameters: { mode: 2 } });
            await step(180, 178, 1);
            assert.equal((await probe.macros.resultsV3(late)).admission, 2);
            assert.equal((await probe.macros.poll(late)).missedDeadlines, 1);
            await probe.macros.stop(late);
            const invalid = await probe.macros.startV3({ ...settings, parameters: { mode: 3 }, openDrain: true });
            await step(190, 188, 1);
            assert.equal((await probe.macros.resultsV3(invalid)).admission, 1);
            await probe.macros.stop(invalid);
            const stalled = await probe.macros.startV3({ ...settings, parameters: { mode: 1 }, openDrain: true });
            const after = await step(200, 198, 1);
            assert.equal(after.readUInt32LE(0), 0);
            assert.equal(after[9], 2);
            assert.equal((await probe.macros.poll(stalled)).state, 'timeout');
            assert.equal((await step(500)).readUInt32LE(4), 0);
            const active = await probe.macros.startV3({ ...settings, openDrain: true });
            assert.equal((await step(520, 518, 1)).readUInt32LE(0), 568);
            assert.equal((await step(569))[8], 1);
            await probe.macros.stop(active);
            assert.equal((await step(570))[8], 0);
            const assertedStall = await probe.macros.startV3({ ...settings, openDrain: true });
            await step(580, 578, 1);
            assert.equal((await step(629))[8], 1);
            await probe.macros.send(assertedStall, 5);
            const released = await step(630);
            assert.equal(released[9], 3);
            assert.equal(released[8], 0);
            assert.equal((await probe.macros.poll(assertedStall)).state, 'timeout');
            const expired = await probe.macros.startV3(settings);
            await step(100900);
            assert.equal((await probe.macros.poll(expired)).state, 'timeout');
            assert.equal((await step(100901)).readUInt32LE(4), 0);
            const complete = await probe.macros.startV3(settings);
            for (let index = 0; index < 4; ++index) {
                const timestamp = 101000 + 200 * index;
                await step(timestamp, timestamp - 2, 1);
                await step(timestamp + 140);
            }
            assert.equal((await probe.macros.poll(complete)).state, 'done');
            assert.deepEqual(await probe.macros.resultsV3(complete), { admission: 0, done: 4 });
            assert.equal((await step(102000)).readUInt32LE(4), 0);
            run('arm-none-eabi-gcc', [...flags, `-Wl,-T,firmware/macro/module.ld,--defsym,MACRO_BASE=${base}`,
                '-o', module, 'tests/macro_timed_fixture.c']);
            run(process.execPath, ['host/tools/pack-macro.mjs', module, pkg, base, 'legacy', '1', 'input', '4', 'output']);
            await probe.macros.replace(readFileSync(pkg));
            const legacy = await probe.macros.startTimed({ input: { name: 'input', pin: 1 },
                output: { name: 'output', pin: 2 }, durationMs: 100 });
            const legacyTime = (await step(102010, 102008, 1)).readUInt32LE(0);
            assert.equal(legacyTime - 102008, 76 - 26);
            await step(102150);
            const legacyStatus = await probe.macros.poll(legacy);
            assert.equal(legacyStatus.result, 0);
            assert.equal(legacyStatus.completedPulses, 1);
            await probe.macros.stop(legacy);
        } finally {
            await probe.close();
        }
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});

test('Master executes ABI 3 Thumb code with named inputs and reset globals', { timeout: 15000 }, async () => {
    const directory = mkdtempSync(join(tmpdir(), 'cortex-probe-macro-v3-'));
    try {
        const runner = join(directory, 'runner.elf'), module = join(directory, 'module.elf');
        const pkg = join(directory, 'module.bin'), manifest = join(directory, 'manifest.json');
        run('arm-none-eabi-gcc', [...flags, '-fno-builtin', '-DPROBE_PROFILE_CONNECTED=1', '-DPROBE_BENCH_PERSISTENCE=1',
            '-Wl,-T,tests/macro_timed_runner.ld', '-o', runner, 'tests/macro_timed_runner.c',
            'firmware/macro/runtime.c', 'firmware/macro/module.c', 'firmware/bench/store.c', 'firmware/protocol/wire.c',
            'firmware/protocol/dispatch.c', 'firmware/board/gpio_lease.c', 'firmware/resource/manager.c',
            'firmware/safety/session.c', 'firmware/scheduler/timing.c', '-lgcc']);
        const probe = await openRunner(runner);
        let stage = 'observe';
        try {
            const lease = Buffer.alloc(4);
            lease.writeUInt32LE(250);
            await probe.request(0x0400, lease);
            const production = await probe.macros.capabilitiesV3();
            assert.equal(production.services & 4, 0);
            const productionBase = `0x${production.loadAddress.toString(16)}`;
            run('arm-none-eabi-gcc', [...flags, `-Wl,-T,firmware/macro/module-v3.ld,--defsym,MACRO_BASE=${productionBase}`,
                '-o', module, 'tests/macro_v3_timed_fixture.c']);
            writeFileSync(manifest, JSON.stringify({ name: 'timed', version: 1, capture: 'timed', maxSamples: 4,
                endpoints: ['input', 'output'], parameters: [{ name: 'mode', type: 'u32', min: 0, max: 3 }],
                results: [{ name: 'admission', type: 'u32', min: 0, max: 4 }, { name: 'done', type: 'u32', min: 0, max: 4 }] }));
            run(process.execPath, ['host/tools/pack-macro-v3.mjs', module, pkg, productionBase, manifest]);
            await probe.macros.load(readFileSync(pkg));
            await assert.rejects(probe.macros.startV3({ bindings: { input: 1, output: 2 }, parameters: { mode: 0 },
                durationMs: 100, samples: 4 }), error => error instanceof ProbeError && error.status === 3);
            await probe.safety.release();
            await probe.safety.observe(15000);
            stage = 'capabilities';
            const capabilities = await probe.macros.capabilitiesV3();
            assert.equal(capabilities.codeBytes, 65536);
            assert.equal(capabilities.dataBytes, 16384);
            assert.equal(capabilities.services & 4, 0);
            assert.equal(capabilities.dataAddress, capabilities.loadAddress + 81920);
            const base = `0x${capabilities.loadAddress.toString(16)}`;
            run('arm-none-eabi-gcc', [...flags, `-Wl,-T,firmware/macro/module-v3.ld,--defsym,MACRO_BASE=${base}`,
                '-o', module, 'tests/macro_v3_fixture.c']);
            writeFileSync(manifest, JSON.stringify({ name: 'counter', version: 1, maxSamples: 4,
                endpoints: ['first', 'second'], parameters: [{ name: 'weight', type: 'u32', min: 0, max: 10 }],
                results: [{ name: 'total', type: 'u32', min: 0, max: 100 }, { name: 'observed', type: 'u32', min: 0, max: 100 }] }));
            run(process.execPath, ['host/tools/pack-macro-v3.mjs', module, pkg, base, manifest]);
            const bytes = readFileSync(pkg);
            stage = 'load';
            await probe.macros.load(bytes);
            stage = 'describe';
            const description = await probe.macros.describeV3();
            assert.deepEqual(description.endpoints, ['first', 'second']);
            assert.equal((await probe.macros.list())[0].name, 'counter');
            assert.ok(description.initialBytes > 0 && description.dataBytes > description.initialBytes);
            const settings = { bindings: { first: 1, second: 2 }, parameters: { weight: 3 }, hz: 10000, samples: 4 };
            await assert.rejects(probe.macros.startV3({ ...settings, parameters: { weight: 11 } }), RangeError);
            const corrupt = Buffer.from(bytes);
            corrupt[corrupt.length - 1] ^= 1;
            await assert.rejects(probe.macros.replace(corrupt), /payload/);
            for (let iteration = 0; iteration < 2; ++iteration) {
                stage = `start ${iteration}`;
                const id = await probe.macros.startV3(settings);
                const step = Buffer.alloc(9);
                stage = `service ${iteration}`;
                await probe.request(0x06ff, step);
                stage = `poll ${iteration}`;
                assert.equal((await probe.macros.poll(id)).state, 'done');
                assert.deepEqual(await probe.macros.resultsV3(id), { total: 19, observed: 4 });
            }
            stage = 'matrix runner';
            await probe.macros.unload();
            await probe.safety.release();
            const pads = Array(16).fill(0); pads[1] = 11; pads[2] = 12;
            let matrixPolls = 0;
            const matrixProbe = { safety: probe.safety, system: { getPinout: async () => ({ name: 'fixture', pads }) },
                macros: { ...probe.macros, poll: async id => {
                    if (++matrixPolls % 2 === 0) await probe.request(0x06ff, Buffer.alloc(9));
                    return probe.macros.poll(id);
                } } };
            const matrix = planMatrix({ version: 1, fixtureId: 'fixture', seed: 42, iterations: 2,
                pins: [{ id: 'one', channel: 1, packagePin: 11, access: 'observe' },
                    { id: 'two', channel: 2, packagePin: 12, access: 'observe' }], selectedPins: ['one'],
                features: [{ id: 'counter', peripheral: 'GPIO', module: 'counter', bindings: { first: 'one', second: 'two' },
                    parameters: { weight: { values: [3] } }, capture: { hz: 10000, samples: 4 }, checks: { total: { equals: 19 } } }] });
            const matrixReport = await executeMatrix(matrixProbe, matrix, async () => bytes);
            assert.deepEqual(matrixReport.cases.map(item => item.outcome), ['pass', 'pass']);
            assert.equal(matrixReport.timing[0].executed, 2);
            assert.equal(matrixReport.timing[0].polls, 4);
            await probe.safety.observe(15000);
            assert.equal((await probe.macros.inspect()).module, null);
            await probe.macros.load(bytes);
            stage = 'persistent library';
            assert.equal((await probe.bench.capabilities()).writable, true);
            await probe.bench.saveModule();
            const secondManifest = JSON.parse(readFileSync(manifest, 'utf8'));
            secondManifest.name = 'counter2';
            writeFileSync(manifest, JSON.stringify(secondManifest));
            run(process.execPath, ['host/tools/pack-macro-v3.mjs', module, pkg, base, manifest]);
            const second = readFileSync(pkg);
            await probe.bench.putModule('counter2', second);
            await assert.rejects(probe.bench.putConfig('invalid', { pins: [] }), TypeError);
            await probe.bench.putConfig('fixture', { kind: 'fixture', target: 'test', pins: [1, 2], revision: 1 });
            await probe.bench.putConfig('target', { kind: 'target', identity: 'test' });
            await probe.bench.putConfig('calibration', { kind: 'calibration', uncertainty: 2 });
            assert.deepEqual((await probe.bench.list()).map(record => record.name),
                ['counter', 'counter2', 'fixture', 'target', 'calibration']);
            assert.deepEqual(await probe.bench.readModule('counter2'), second);
            assert.deepEqual(await probe.bench.getConfig('fixture'), { kind: 'fixture', target: 'test', pins: [1, 2], revision: 1 });
            await probe.bench.restoreModule('counter2');
            assert.equal((await probe.macros.describeV3()).name, 'counter2');
            await probe.bench.removeModule('counter');
            await probe.bench.removeConfig('fixture');
            await probe.bench.removeConfig('target');
            await probe.bench.removeConfig('calibration');
            assert.deepEqual((await probe.bench.list()).map(record => record.name), ['counter2']);
            stage = 'transition counter migration';
            run('arm-none-eabi-gcc', [...flags, `-Wl,-T,firmware/macro/module.ld,--defsym,MACRO_BASE=${base}`,
                '-o', module, 'tests/macro_v1_counter_fixture.c']);
            run(process.execPath, ['host/tools/pack-macro.mjs', module, pkg, base, 'legacy', '1', 'input', '4']);
            await probe.macros.replace(readFileSync(pkg));
            const legacy = await probe.macros.start({ bindings: { input: 1 }, hz: 10000, samples: 4 });
            await probe.request(0x06ff, Buffer.alloc(9));
            const legacyResult = await probe.macros.poll(legacy);
            assert.equal(legacyResult.state, 'done');
            assert.equal(legacyResult.result, 4);
            run('arm-none-eabi-gcc', [...flags, `-Wl,-T,firmware/macro/module-v3.ld,--defsym,MACRO_BASE=${base}`,
                '-o', module, 'firmware/macro/examples/transition_counter_v3.c']);
            run(process.execPath, ['host/tools/pack-macro-v3.mjs', module, pkg, base,
                'firmware/macro/examples/transition_counter_v3.json']);
            await probe.macros.replace(readFileSync(pkg));
            for (let iteration = 0; iteration < 2; ++iteration) {
                const migrated = await probe.macros.startV3({ bindings: { first: 1, second: 2 },
                    parameters: { weight: 2 }, hz: 10000, samples: 4 });
                await probe.request(0x06ff, Buffer.alloc(9));
                assert.equal((await probe.macros.poll(migrated)).state, 'done');
                assert.deepEqual(await probe.macros.resultsV3(migrated), { first: legacyResult.result, second: legacyResult.result });
            }
            stage = 'timestamped edges';
            assert.deepEqual(await probe.macros.edgeInfoV3(),
                { resolutionUs: 4, measuredUncertaintyUs: null, endpoints: 4, clockHz: 1000000 });
            run('arm-none-eabi-gcc', [...flags, `-Wl,-T,firmware/macro/module-v3.ld,--defsym,MACRO_BASE=${base}`,
                '-o', module, 'tests/macro_v3_edges_fixture.c']);
            for (const endpoints of [['DIR', 'STEP'], ['clock', 'signal']]) {
                writeFileSync(manifest, JSON.stringify({ name: 'edges', version: 1, capture: 'edges', maxSamples: 4,
                    endpoints, parameters: [], results: ['count', 'first', 'second'].map(name =>
                        ({ name, type: 'u32', min: 0, max: 1000 })) }));
                run(process.execPath, ['host/tools/pack-macro-v3.mjs', module, pkg, base, manifest]);
                await probe.macros.replace(readFileSync(pkg));
                assert.equal((await probe.macros.describeV3()).capability, 2);
                assert.equal((await probe.macros.list())[0].capability, 'timestamped-edges');
                const settings = { bindings: { [endpoints[0]]: 3, [endpoints[1]]: 7 }, parameters: {}, hz: 1000000, samples: 4 };
                await assert.rejects(probe.macros.startV3({ ...settings, hz: 10000 }), RangeError);
                const id = await probe.macros.startV3(settings);
                await probe.request(0x06ff, Buffer.alloc(9));
                assert.equal((await probe.macros.poll(id)).state, 'done');
                assert.deepEqual(await probe.macros.resultsV3(id), { count: 4, first: 26, second: 18 });
                const overflowId = await probe.macros.startV3(settings);
                const overflow = Buffer.alloc(9); overflow[8] = 16;
                await probe.request(0x06ff, overflow);
                assert.equal((await probe.macros.poll(overflowId)).state, 'overflow');
            }
            const edgeSettings = { bindings: { clock: 3, signal: 7 }, parameters: {}, hz: 1000000, samples: 4 };
            const stopped = await probe.macros.startV3(edgeSettings);
            await probe.macros.stop(stopped);
            assert.equal((await probe.macros.poll(stopped)).state, 'stopped');
            const timedOut = await probe.macros.startV3(edgeSettings);
            const expiry = Buffer.alloc(9); expiry.writeUInt32LE(2000000);
            await probe.request(0x06ff, expiry);
            assert.equal((await probe.macros.poll(timedOut)).state, 'timeout');
        } catch (error) { throw new Error(`ABI 3 test failed during ${stage}`, { cause: error }); }
        finally { await probe.close(); }
    } finally { rmSync(directory, { recursive: true, force: true }); }
});