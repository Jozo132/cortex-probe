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

function renderCh32(archive, matrix, inventoryUrl) {
    assert.equal(archive.schemaVersion, 1);
    assert.equal(matrix.schemaVersion, 1);
    const devices = matrix.devices.filter(device => device.id === archive.target);
    assert.equal(devices.length, 1, 'Expected one CH32V003 in the pinned unified inventory');
    const [device] = devices;
    const {benchQualification: bench, peripheralInventory: inventory} = device;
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
        `**${device.name}** · ${device.core} · ${inventory.ready}/${inventory.total} listed peripheral blocks implemented or verified in Cortex-emu. [Device inventory](${inventoryUrl}/${device.inventory}) · [Probe report](${archive.report})`,
        '',
        '| Area | Recorded coverage |',
        '| --- | --- |',
        `| WCH SWIO | ${n(swio.attachCycles)} attach cycles, ${n(swio.dataPairs)} DATA0 pairs with ${n(swio.dataMismatches)} mismatches, and ${n(swio.flashBytesVerified)} flash bytes verified. GDB single-step ${swio.gdbSingleStep ? 'passed' : 'failed'}. Detach recovery used a ${swio.gdbDetachRecovery}. |`,
        `| Passive capture | TIM1/TIM2 PWM, software GPIO, UART TX bit timing, and ${n(spi.decoded)} decoded SPI frames with ${n(spi.mismatches)} mismatches. |`,
        `| Emulator replay | ${bench.siliconAgreement}. Replay revision \`${bench.emulatorRevision.slice(0, 8)}\`. |`,
        `| Timing | ${bench.timingEvidence} Model calibration remains \`${device.timingCalibration}\`. |`,
    ].join('\n');
}

module.exports = {renderMm32, renderCh32};
