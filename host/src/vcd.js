// @ts-check
"use strict";

/** @param {readonly number[]} samples @param {{clockHz: number, divisor256: number, mask?: number}} config */
export function captureVcd(samples, { clockHz, divisor256, mask = 65535 }) {
    if (!samples.length || !Number.isSafeInteger(clockHz) || clockHz <= 0 ||
        !Number.isSafeInteger(divisor256) || divisor256 <= 0 ||
        !Number.isInteger(mask) || mask < 1 || mask > 0x3ffff) throw new RangeError("Invalid waveform configuration");
    const pins = Array.from({ length: 18 }, (_, pin) => pin).filter(pin => mask & (1 << pin));
    const symbol = (/** @type {number} */ pin) => String.fromCharCode(33 + pin);
    const lines = ["$timescale 1ps $end", "$scope module cortex_probe $end",
        ...pins.map(pin => `$var wire 1 ${symbol(pin)} D${pin} $end`),
        "$upscope $end", "$enddefinitions $end", "#0", "$dumpvars"];
    const numerator = BigInt(divisor256) * 1000000000000n;
    const denominator = BigInt(clockHz) * 128n;
    let previous = 0;
    for (const [index, sample] of samples.entries()) {
        if (!Number.isInteger(sample) || sample < 0 || sample > 0x3ffff) throw new RangeError("Invalid digital sample");
        const changed = index === 0 ? mask : (sample ^ previous) & mask;
        if (changed) {
            if (index) lines.push(`#${(BigInt(index) * numerator + denominator / 2n) / denominator}`);
            for (const pin of pins) {
                if (changed & (1 << pin)) lines.push(`${(sample >> pin) & 1}${symbol(pin)}`);
            }
        }
        if (!index) lines.push("$end");
        previous = sample;
    }
    return `${lines.join("\n")}\n`;
}