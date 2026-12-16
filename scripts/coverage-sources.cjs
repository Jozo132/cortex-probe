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

module.exports = {renderMm32};
