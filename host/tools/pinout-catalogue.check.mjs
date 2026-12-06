import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveTargetPinout, resolveTimerFixture } from '../src/pinout.js';
import { validateBoardPolicy } from '../src/targets.js';

const load = async (path) => JSON.parse(await readFile(new URL(path, import.meta.url), 'utf8'));
const target = await load('../targets/stm32f103c8t6.json');
const fixture = await load('../../targets/stm32f103c8/sram-agent/carrier-fixture.json');
const matrix = await load('../targets/profile-a-gpio-af-matrix.json');
const signals = fixture.lines.map(({ timer }) => `TIM1_${timer}`);
const remap = 'AFIO.MAPR.TIM1_REMAP';

test('Profile A2 moves only D11 to PB1 and does not change Profile A', async () => {
    const profileA = validateBoardPolicy(await load('../targets/blue-pill-rp2350a.json'));
    const profileA2 = validateBoardPolicy(await load('../targets/blue-pill-rp2350a-a2.json'));
    assert.equal(profileA.id, 'blackpill-bluepill-profile-a');
    assert.equal(profileA2.id, 'blackpill-bluepill-profile-a2');
    assert.deepEqual(profileA.pins.D11, { probe: 11, target: 'PB6' });
    const { id, notes, ...policy } = profileA2;
    assert.deepEqual({ id: profileA.id, notes: profileA.notes, ...policy }, {
        ...profileA, pins: { ...profileA.pins, D11: { probe: 11, target: 'PB1' } },
    });
    const fixtureA2 = await load('../../targets/stm32f103c8/sram-agent/carrier-fixture-a2.json');
    const original = await resolveTimerFixture(target, fixture);
    const variant = await resolveTimerFixture(target, fixtureA2);
    assert.equal(variant.profile, id);
    assert.equal(original.profile, profileA.id);
    assert.deepEqual(variant.configuration, original.configuration);
    assert.deepEqual(variant.lines, original.lines.map((line) => line.fixtureSignal === 'W_L' ? { ...line, probe: 11 } : line));
    for (const line of variant.lines) assert.equal(profileA2.pins[`D${line.probe}`].target, line.pad);
});

test('pinned F103 catalogue resolves both complete TIM1 settings on LQFP48', async () => {
    const { device, package: packageName, solutions } = await resolveTargetPinout(target, { signals });
    assert.equal(device, 'STM32F103C8T6');
    assert.equal(packageName, 'LQFP48');
    assert.deepEqual(solutions.map((solution) => solution.configuration[remap]).sort(), [0, 1]);
    assert.deepEqual(solutions.find((solution) => solution.configuration[remap] === 0).routes.map(({ pad }) => pad),
        ['PA8', 'PB13', 'PA9', 'PB14', 'PA10', 'PB15']);
});

test('Profile A catalogue fit does not imply a physical connection', async () => {
    const result = await resolveTimerFixture(target, fixture);
    assert.deepEqual(result.configuration, { [remap]: 1 });
    assert.deepEqual(result.lines.map(({ pad, position, probe }) => [pad, position, probe]), [
        ['PA8', '29', 8], ['PA7', '17', 7], ['PA9', '30', 9], ['PB0', '18', 15], ['PA10', '31', 10], ['PB1', '19', null],
    ]);
    assert.equal(result.lines.at(-1).fixtureSignal, 'W_L');
    const wrongFixture = structuredClone(fixture);
    wrongFixture.lines.at(-1).target = 'PB6';
    await assert.rejects(resolveTimerFixture(target, wrongFixture), { code: 'fixture-mismatch' });
});

test('the runtime loader reports absent and unsupported data', async () => {
    await assert.rejects(resolveTargetPinout(target, { signals, catalogue: fileURLToPath(new URL('.', import.meta.url)) }), { code: 'missing-data' });
    await assert.rejects(resolveTargetPinout({ ...target, pinout: { ...target.pinout, vendor: 'rp' } }, { signals }), { code: 'unsupported-data' });
});

test('catalogue solutions agree with the recorded Profile A TIM1 route matrix', async () => {
    const carrier = await resolveTimerFixture(target, fixture);
    assert.equal(carrier.profile, matrix.profileId);
    assert.equal(carrier.device, matrix.device);
    assert.equal(carrier.package, matrix.package);
    const hilLines = new Map(matrix.hilLines.map((line) => [line.channel, line]));
    const hilRoutes = matrix.routes.filter((route) => signals.includes(route.signal));
    assert.deepEqual(hilRoutes.map((route) => route.signal).sort(), signals.filter((signal) => signal !== 'TIM1_CH3N').sort());

    for (const value of [0, 1]) {
        const routes = hilRoutes.filter((route) => Number.parseInt(route.remap.value, 2) === value);
        const { solutions } = await resolveTargetPinout(target, {
            signals: routes.map((route) => route.signal), configuration: { [remap]: value },
        });
        assert.ok(solutions.some((solution) => solution.routes.every((resolved, index) => {
            const route = routes[index];
            const [channel] = route.channels;
            const line = hilLines.get(channel);
            return route.channels.length === 1 && route.remap.register === 'AFIO_MAPR' && route.remap.field === 'TIM1_REMAP' &&
                resolved.pad === line.targetPin && resolved.position === String(line.packagePin) && resolved.requires[remap] === value;
        })), `No catalogue solution matches the HIL routes for TIM1_REMAP=${value}`);
    }

    const wired = new Map(matrix.hilLines.map((line) => [line.targetPin, line]));
    for (const line of carrier.lines) {
        const hil = wired.get(line.pad);
        assert.equal(line.probe, hil?.probePin ?? null, line.fixtureSignal);
        if (hil) assert.equal(line.position, String(hil.packagePin), line.fixtureSignal);
    }
    assert.equal(hilLines.get('D11').targetPin, 'PB6');
});