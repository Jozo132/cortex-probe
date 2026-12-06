import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveTargetPinout, resolveTimerFixture } from '../src/pinout.js';

const load = async (path) => JSON.parse(await readFile(new URL(path, import.meta.url), 'utf8'));
const target = await load('../targets/stm32f103c8t6.json');
const fixture = await load('../../targets/stm32f103c8/sram-agent/carrier-fixture.json');
const signals = fixture.lines.map(({ timer }) => `TIM1_${timer}`);
const remap = 'AFIO.MAPR.TIM1_REMAP';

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