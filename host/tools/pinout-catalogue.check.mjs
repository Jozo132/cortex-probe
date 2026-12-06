import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { normalizePinout, resolveTargetPinout, resolveTimerFixture } from '../src/pinout.js';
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
    await assert.rejects(resolveTargetPinout({ ...target, pinout: { ...target.pinout, vendor: '../rp' } }, { signals }), { code: 'missing-data' });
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

for (const [family, die, swap] of [
    ['stm32f0', 'stm32f030c6', true], ['stm32f3', 'stm32f301c6', true],
    ['stm32f4', 'stm32f401cb', false], ['stm32f7', 'stm32f722ic', true],
    ['stm32c0', 'stm32c011d6', true], ['stm32g0', 'stm32g030c6', true],
    ['stm32g4', 'stm32g431c6', true], ['stm32h7', 'stm32h723ve', true],
    ['stm32l4', 'stm32l412c8', true], ['stm32u5', 'stm32u535cb', true],
]) {
    test(`${family} catalogue resolves conventional AF and available swaps`, async () => {
        const document = await load(`../../tools/mcu_data_generated/data/stm32/mcu/${die}.json`);
        const pkg = document.packages[0];
        const device = pkg.variant.replace(/[xX]/g, '6');
        const candidate = { ...target, id: `test.${die}`, silicon: { ...target.silicon, device, package: pkg.name },
            pinout: { vendor: 'stm32', die } };
        const normalized = normalizePinout(document, { device, packageName: pkg.name });
        const afRoute = normalized.routes.find(route => route.af !== undefined);
        assert.ok(afRoute);
        const afResult = await resolveTargetPinout(candidate, { signals: [afRoute.signal] });
        assert.ok(afResult.solutions.some(solution => solution.routes[0].pad === afRoute.pad && solution.routes[0].af === afRoute.af));
        if (swap) {
            const route = normalized.routes.find(item => Object.entries(item.requires).some(([field, value]) => field.endsWith('.SWAP') && value === 1));
            assert.ok(route);
            const result = await resolveTargetPinout(candidate, { signals: [route.signal], configuration: route.requires });
            assert.ok(result.solutions.some(solution => solution.routes[0].pad === route.pad));
        }
    });
}

test('H7 analog companion routes are retained without inventing switch requirements', async () => {
    const document = await load('../../tools/mcu_data_generated/data/stm32/mcu/stm32h723ve.json');
    const pkg = document.packages[0];
    const routes = normalizePinout(document, { device: pkg.variant.replace(/[xX]/g, '6'), packageName: pkg.name }).routes;
    assert.ok(routes.some(route => route.pad === 'PC2_C' && route.analog === true));
});

test('RP2350 catalogue resolves independently of STM32 naming', async () => {
    const document = await load('../../tools/mcu_data_generated/data/rp/mcu/rp2350a.json');
    const pkg = document.packages[0];
    const device = pkg.variant.replace(/[xX]/g, '6');
    const candidate = { ...target, id: 'test.rp2350a', silicon: { ...target.silicon, device, package: pkg.name },
        pinout: { vendor: 'rp', die: 'rp2350a' } };
    const route = normalizePinout(document, { device, packageName: pkg.name }).routes.find(item => item.af !== undefined);
    assert.ok(route);
    const result = await resolveTargetPinout(candidate, { signals: [route.signal] });
    assert.equal(result.family, 'rp2350');
    assert.ok(result.solutions.some(solution => solution.routes[0].pad === route.pad));
});

test('rejects the malformed RP2040 AF value instead of silently dropping it', async () => {
    const document = await load('../../tools/mcu_data_generated/data/rp/mcu/rp2040.json');
    assert.throws(() => normalizePinout(document, { device: 'RP2040', packageName: 'QFN56' }), { code: 'unsupported-data' });
});

test('different orderable package variants select their own bondouts', async () => {
    const document = await load('../../tools/mcu_data_generated/data/stm32/mcu/stm32f401cb.json');
    const packages = document.packages.map(pkg => normalizePinout(document, {
        device: pkg.variant.replace(/[xX]/g, '6'), packageName: pkg.name,
    }));
    assert.ok(packages.length >= 2);
    assert.notEqual(packages[0].package, packages[1].package);
    assert.notEqual(packages[0].variant, packages[1].variant);
});

test('fixture matching reports search exhaustion instead of an incorrect mismatch', async () => {
    await assert.rejects(resolveTimerFixture(target, fixture, { maxSearchNodes: 1 }), { code: 'search-limit' });
});