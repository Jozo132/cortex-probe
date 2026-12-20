'use strict';

const assert = require('node:assert/strict');

const mm32Cases = [
    'CPU', 'FLAGS', 'IRQ', 'NEST', 'WAKE', 'SYSTICK',
    'TIMER', 'EVENTS', 'RANGES', 'FILTERS', 'MODES', 'ONESHOT',
    'GPIO', 'ADC', 'SEQ', 'SINGLE', 'BUS', 'DIVISORS',
    'CRC32', 'EXTIRQ', 'CLOCKPWR', 'IRQTHUMB', 'TIMERIRQ', 'TIMERBREAK', 'FLASHHALF', 'IRQLOCKUP', 'FLASHCAL8', 'FLASHCAL24', 'FLASHCAL48', 'FLASHKEY',
];

function renderMm32(signatures) {
    const keys = [...mm32Cases].sort();
    assert.deepEqual(Object.keys(signatures).sort(), keys, 'Review MM32 coverage claims when replay cases change');
    return '**MM32F0010A1T** · ' + keys.length + ' archived silicon signatures cover CPU and interrupts, timers, GPIO, ADC sequencing, serial registers, CRC, clock and power registers, and scratch flash. The same campaign notes record input routes and relative timing. See the [campaign results and measurement limits](docs/mm32-sweep.md).';
}

function renderCh32(archive, matrix) {
    assert.equal(archive.schemaVersion, 1);
    assert.equal(matrix.schemaVersion, 1);
    const devices = matrix.devices.filter(device => device.id === archive.target);
    assert.equal(devices.length, 1, 'Expected one CH32V003 in the pinned unified inventory');
    const [device] = devices;
    const {benchQualification: bench} = device;
    const swio = archive.wchSwio;
    const spi = archive.spiFrames;
    for (const n of [swio.attachCycles, swio.dataPairs, swio.flashBytesVerified, spi.decoded]) {
        assert(Number.isSafeInteger(n) && n > 0, 'Expected a positive CH32V003 observation count');
    }
    for (const [errors, total] of [[swio.dataMismatches, swio.dataPairs], [spi.mismatches, spi.decoded]]) {
        assert(Number.isSafeInteger(errors) && errors >= 0 && errors <= total, 'Invalid CH32V003 mismatch count');
    }
    const n = value => value.toLocaleString('en-US');
    return [
        '### Recorded CH32V003 results',
        '',
        `[Probe report](${archive.report})`,
        '',
        '| Area | Recorded coverage |',
        '| --- | --- |',
        `| WCH SWIO baseline | ${n(swio.attachCycles)} attach cycles, ${n(swio.dataPairs)} DATA0 pairs with ${n(swio.dataMismatches)} mismatches, and ${n(swio.flashBytesVerified)} flash bytes verified. GDB single-step ${swio.gdbSingleStep ? 'passed' : 'failed'}. The original minichlink test used a ${swio.gdbDetachRecovery} after detach. [Current debug coverage](docs/probe-coverage-report.md#native-debug-protocols) |`,
        `| Passive capture | TIM1/TIM2 PWM, software GPIO, UART TX bit timing, and ${n(spi.decoded)} decoded SPI frames with ${n(spi.mismatches)} mismatches. |`,
        `| Emulator replay | ${bench.siliconAgreement}. Replay revision \`${bench.emulatorRevision.slice(0, 8)}\`. |`,
        `| Timing | ${bench.timingEvidence} Model calibration remains \`${device.timingCalibration}\`. |`,
    ].join('\n');
}

function renderCh32Af(archive, matrix) {
    assert.equal(archive.schemaVersion, 1);
    const target = matrix.devices.find(device => device.id === archive.target);
    assert(target && target.alternateFunctionInventory, 'Expected a pinned CH32V003 AF inventory');
    const total = target.alternateFunctionInventory.total;
    const routeCounts = Object.values(archive.routesObserved);
    assert(routeCounts.every(count => Number.isSafeInteger(count) && count >= 0), 'Invalid AF observation count');
    const observed = routeCounts.reduce((sum, count) => sum + count, 0);
    const protectedRoutes = archive.protectedTimerRoutes;
    assert(Number.isSafeInteger(protectedRoutes) && protectedRoutes >= 0, 'Invalid protected timer route count');
    assert(observed + protectedRoutes <= total, 'AF qualification exceeds pin/selector inventory');
    const {physicalFrames: frames, physicalObservations: physical, seededModelCases: seeded} = archive;
    const timerRoutes = archive.routesObserved.TIM1 + archive.routesObserved.TIM2;
    return [
        '#### CH32V003 AF and seeded calibration',
        '',
        `**${observed}/${total} pin/selector entries observed on silicon**, including ${timerRoutes} PWM routes. ${frames} complete frames exercised ${archive.seeds.length} seeds. ${protectedRoutes} timer routes share the reserved SWIO and NRST pads. [Campaign evidence and open configurations](${archive.report})`,
        '',
        `The bench recorded ${physical.timerOutputs} PWM observations, ${physical.uartSlots} UART slots, ${physical.spiSlots} SPI slots and ${physical.adc} internal-reference conversions. The model suite covers ${seeded.timerConfigurations} timer configurations, ${seeded.adcConfigurations} ADC configurations and ${seeded.serialTransactionsPerController} byte sequences per virtual serial controller.`,
    ].join('\n');
}

module.exports = {renderMm32, renderCh32, renderCh32Af};
