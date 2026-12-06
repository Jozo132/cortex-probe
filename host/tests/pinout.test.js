import assert from 'node:assert/strict';
import test from 'node:test';
import { resolvePinout } from '../src/pinout-resolver.js';

const remap = 'AFIO.MAPR.TIM1_REMAP';
const request = { device: 'STM32F103C8T6', packageName: 'LQFP48', signals: ['TIM1_CH1', 'TIM1_CH1N'] };
const document = {
    schema: 2, family: 'stm32f1',
    packages: [{ name: 'LQFP48', variant: 'STM32F103C8Tx', pins: [
        { position: '1', names: ['PA0'] }, { position: '2', names: ['PA1'] },
        { position: '3', names: ['PB0', 'PC0'] },
    ] }],
    gpios: [
        { name: 'PA0', functions: [{ signal: 'TIM1_CH1', requires: { [remap]: 0 } }] },
        { name: 'PA1', functions: [{ signal: 'TIM1_CH1N', requires: { [remap]: 1 } }] },
        { name: 'PB0', functions: [{ signal: 'TEST_A' }] },
        { name: 'PC0', functions: [{ signal: 'TEST_B' }] },
        { name: 'PD0', functions: [{ signal: 'NOT_BONDED' }] },
    ],
};

test('zero and nonzero settings cannot be mixed across a signal set', () => {
    assert.throws(() => resolvePinout(document, request), { code: 'incompatible' });
    const signals = ['TIM1_CH1'];
    assert.throws(() => resolvePinout(document, { ...request, signals, configuration: { [remap]: 1 } }), { code: 'incompatible' });
    assert.deepEqual(resolvePinout(document, { ...request, signals }).solutions[0].configuration, { [remap]: 0 });
});

test('two names on one package position cannot satisfy two signals', () => {
    assert.throws(() => resolvePinout(document, { ...request, signals: ['TEST_A', 'TEST_B'] }), { code: 'incompatible' });
});

test('missing catalogue, package and bonded signal differ from unsupported data', () => {
    assert.throws(() => resolvePinout(null, request), { code: 'missing-data' });
    assert.throws(() => resolvePinout(document, { ...request, packageName: 'LQFP64' }), { code: 'missing-data' });
    assert.throws(() => resolvePinout(document, { ...request, device: 'STM32F103R8T6' }), { code: 'missing-data' });
    assert.throws(() => resolvePinout(document, { ...request, signals: ['NOT_BONDED'] }), { code: 'missing-route' });
    assert.equal(resolvePinout({ ...document, family: 'stm32h7' }, { ...request, signals: ['TIM1_CH1'] }).family, 'stm32h7');
    assert.throws(() => resolvePinout({ ...document, schema: 1 }, request), { code: 'unsupported-data' });
});