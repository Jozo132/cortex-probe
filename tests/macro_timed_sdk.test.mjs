import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { CortexProbe, ProbeError } from '../host/src/index.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const flags = ['-mcpu=cortex-m33', '-mthumb', '-mfloat-abi=soft', '-Os', '-ffreestanding',
    '-ffunction-sections', '-fdata-sections', '-nostdlib', '-Ifirmware'];
const run = (executable, args) => execFileSync(executable, args, { cwd: root, encoding: 'utf8' });

test('Master loads and executes a separately linked timed Thumb macro', { timeout: 15000 }, async () => {
    const directory = mkdtempSync(join(tmpdir(), 'cortex-probe-macro-test-'));
    let child;
    try {
        const runner = join(directory, 'runner.elf'), module = join(directory, 'module.elf'), pkg = join(directory, 'module.bin');
        run('arm-none-eabi-gcc', [...flags, '-fno-builtin', '-DPROBE_PROFILE_CONNECTED=1',
            '-DPROBE_PROFILE_NAME="blackpill-bluepill-profile-a"', '-Wl,-T,tests/macro_timed_runner.ld', '-o', runner,
            'tests/macro_timed_runner.c', 'firmware/macro/runtime.c', 'firmware/macro/module.c',
            'firmware/protocol/wire.c', 'firmware/protocol/dispatch.c', 'firmware/board/gpio_lease.c',
            'firmware/resource/manager.c', 'firmware/safety/session.c', 'firmware/scheduler/timing.c', '-lgcc']);
        child = spawn('qemu-system-arm', ['-M', 'mps2-an505', '-kernel', runner, '-display', 'none', '-serial', 'none',
            '-monitor', 'none', '-chardev', 'stdio,id=host,signal=off', '-semihosting-config', 'enable=on,target=native,chardev=host']);
        child.stderr.on('data', data => process.stderr.write(data));
        const probe = await CortexProbe.connect({ transport: {
            onData: callback => child.stdout.on('data', callback),
            onDisconnect: callback => { child.on('error', callback); child.stdin.on('error', callback); },
            write: data => new Promise((resolve, reject) => child.stdin.write(data, error => error ? reject(error) : resolve())),
            close: async () => { child.kill(); await once(child, 'close'); }
        } });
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
        } finally {
            await probe.close();
        }
    } finally {
        child?.kill();
        rmSync(directory, { recursive: true, force: true });
    }
});