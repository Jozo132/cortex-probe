import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { adcStatusReference, compareAdcStatus, compareExperiment, definition, executeAdcSoftwareTrigger } from "../src/experiment.js";
import { stm32f103AdcBackend } from "../src/stm32f103-adc.js";

const evidence = JSON.parse(await readFile(new URL("../../evidence/stm32f103/adc-vrefint-verified-20261204.json", import.meta.url)));
const reference = adcStatusReference(evidence);

test("physical ADC1 adapter consumes an offline SWD transcript and restores RCC state", async () => {
    const clock = 0x40021018, reset = 0x4002100c, adc = 0x40012400, control = adc + 8;
    const initialClock = 4, initialReset = 8, adcClock = 1 << 9;
    const read = (address, value) => ["read", address, value];
    const write = (address, value) => ["write", address, value];
    const transcript = [read(clock, initialClock), read(reset, initialReset), write(clock, initialClock | adcClock),
        read(clock, initialClock | adcClock), write(reset, initialReset | adcClock), write(reset, initialReset),
        write(control, 0x008e0001), ["settle"],
        write(control, 0x008e0009), read(control, 0x008e0001), write(control, 0x008e0005), read(control, evidence.registers.calibrated),
        write(adc + 12, 7 << 21), write(adc + 0x34, 17), read(adc, evidence.registers.beforeFirstTrigger),
        ...evidence.samples.flatMap(({ status, data, statusAfterRead }) => [
            write(control, 0x00de0001), read(adc, 0x10), read(adc, status), read(adc + 0x4c, data), read(adc, statusAfterRead),
        ]), write(reset, initialReset | adcClock), write(reset, initialReset), write(clock, initialClock)];
    function advance(operation, address, value) {
        const [expectedOperation, expectedAddress, expectedValue] = transcript.shift() ?? [];
        assert.deepEqual([operation, address], [expectedOperation, expectedAddress]);
        if (operation === "write") assert.equal(value, expectedValue);
        return expectedValue;
    }
    const result = await executeAdcSoftwareTrigger(stm32f103AdcBackend({
        read32: address => advance("read", address),
        write32: (address, value) => advance("write", address, value),
    }, { settle: () => advance("settle") }));
    assert.equal(result.outcome, "match");
    assert.equal(compareAdcStatus(result.observed, reference).outcome, "match");
    assert.deepEqual(transcript, []);
});

test("ADC status comparison reports the first wrong status or event", () => {
    const wrongStatus = structuredClone(reference);
    wrongStatus[2].value = 0x10;
    wrongStatus[4].value = 0;
    assert.deepEqual(compareAdcStatus(wrongStatus, reference), { outcome: "mismatch", difference: {
        index: 2, expected: reference[2], actual: wrongStatus[2],
    } });
    const wrongOrder = structuredClone(reference);
    [wrongOrder[2], wrongOrder[3]] = [wrongOrder[3], wrongOrder[2]];
    assert.deepEqual(compareAdcStatus(wrongOrder, reference), { outcome: "mismatch", difference: {
        index: 2, expected: reference[2], actual: wrongOrder[2],
    } });
});

test("ADC experiment reports unsupported without touching a backend missing a capability", async () => {
    const result = await executeAdcSoftwareTrigger({ capabilities: ["adc1-regular-software-trigger"],
        withAdc: () => assert.fail("Unsupported backend must not be used") });
    assert.deepEqual(result, { outcome: "unsupported", reason: "Missing ADC capabilities", missing: ["adc1-ordered-status"] });
});

test("observer VREFINT mailbox frames remain inconclusive without an independent analog reference", async () => {
    const fixture = JSON.parse(gunzipSync(await readFile(new URL(
        "../../evidence/stm32f103/characterization-profile-a-20261204.json.gz", import.meta.url))));
    const frames = fixture.frames.filter(frame => frame.suite === "adc" && frame.channel === 17);
    assert.equal(frames.length, 8);
    for (const frame of frames) {
        const observed = frame.codes.flatMap((code, index) => index % 2 ? [] : [code | (frame.codes[index + 1] << 16)]);
        assert.deepEqual(compareExperiment(frame, definition(frame), [0, true, frame.target.status, 0, 0, ...observed]), {
            outcome: "inconclusive", reason: "No independent virtual VREFINT reference",
        });
    }
});