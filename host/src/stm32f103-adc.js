import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

const reset = 0x4002100c, clock = 0x40021018, adc1 = 0x40012400;
const enableAdc1 = 1 << 9;
const sr = adc1, cr2 = adc1 + 8, smpr1 = adc1 + 12, sqr3 = adc1 + 0x34, dr = adc1 + 0x4c;
const endOfConversion = 1 << 1, started = 1 << 4;
const regularSoftware = 0x008e0001;

export function stm32f103AdcBackend(memory, { settle = () => delay(1) } = {}) {
    const capabilities = typeof memory?.read32 === "function" && typeof memory?.write32 === "function" ?
        ["adc1-regular-software-trigger", "adc1-ordered-status"] : [];
    const read = address => memory.read32(address);
    const write = (address, value) => memory.write32(address, value >>> 0);
    async function waitFor(address, mask, expected) {
        const deadline = performance.now() + 1000;
        do {
            const value = await read(address);
            if ((value & mask) === expected) return value;
        } while (performance.now() < deadline);
        throw new Error("ADC1 calibration or conversion timed out");
    }
    return {
        capabilities,
        async withAdc(initialState, execute) {
            assert.deepEqual(initialState, { peripheral: "adc1", idle: true, reset: true,
                channel: "internal-reference", sampleCycles: 239.5 });
            const originalClock = await read(clock), originalReset = await read(reset);
            assert.equal((originalClock | originalReset) & enableAdc1, 0, "ADC1 must be idle before the experiment");
            const resetAdc = async () => {
                await write(reset, originalReset | enableAdc1);
                await write(reset, originalReset);
            };
            try {
                await write(clock, originalClock | enableAdc1);
                await read(clock);
                await resetAdc();
                await write(cr2, regularSoftware);
                await settle();
                for (const calibration of [1 << 3, 1 << 2]) {
                    await write(cr2, regularSoftware | calibration);
                    await waitFor(cr2, calibration, 0);
                }
                await write(smpr1, 7 << 21);
                await write(sqr3, 17);
                return await execute({
                    trigger: () => write(cr2, regularSoftware | (1 << 22) | (1 << 20)),
                    waitForCompletion: () => waitFor(sr, endOfConversion, endOfConversion),
                    readStatus: () => read(sr),
                    readData: () => read(dr),
                    statusState: value => (value & endOfConversion) ? "complete" : (value & started) ? "consumed" : "idle",
                });
            } finally {
                try { await resetAdc(); } finally { await write(clock, originalClock); }
            }
        },
    };
}