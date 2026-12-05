// @ts-check
"use strict";

import assert from "node:assert/strict";
import test from "node:test";
import { createStm32Programmer } from "../src/stm32-programmer.js";

const FLASH_STATUS = 0x4002200c;

function makeProgrammer(memory, options = {}, progress = () => {}) {
    class Base {
        constructor(/** @type {any} */ settings) { this.settings = settings; }
    }
    return createStm32Programmer(Base, /** @type {any} */ (memory), Buffer.alloc(4), progress, options);
}

async function writeHalfword(programmer) {
    const packet = Buffer.alloc(16);
    packet[0] = 0xf2;
    packet[1] = 0x48;
    packet.writeUInt32LE(0x08000000, 2);
    packet.writeUInt16LE(2, 6);
    await programmer.out(packet);
    await programmer.out(Buffer.from([0x34, 0x12]));
}

test("STM32 flash status polling waits for program completion and reports the phase", async () => {
    const writes = [];
    const reads = [];
    const phases = [];
    const progress = [];
    const statuses = [1, 0];
    const memory = {
        write16: async (/** @type {number} */ address, /** @type {number} */ value) => writes.push([address, value]),
        read32: async (/** @type {number} */ address) => {
            reads.push(address);
            return statuses.shift() ?? 0;
        }
    };
    const programmer = makeProgrammer(memory, { flashStatusPolling: true, onFlashPhase: event => phases.push(event) }, event => progress.push(event));

    await writeHalfword(programmer);

    assert.deepEqual(writes, [[0x08000000, 0x1234]]);
    assert.deepEqual(reads, [FLASH_STATUS, FLASH_STATUS]);
    assert.deepEqual(phases.map(({ phase, outcome, polls, flashSr }) => ({ phase, outcome, polls, flashSr })), [
        { phase: "program", outcome: "complete", polls: 2, flashSr: 0 }
    ]);
    assert.deepEqual(progress, []);
});

test("STM32 page erase polling is bounded and reports each FLASH_SR read", async () => {
    const writes = [];
    const phases = [];
    const statuses = [1, 1, 0];
    const memory = {
        write32: async (/** @type {number} */ address, /** @type {number} */ value) => writes.push([address, value]),
        read32: async (/** @type {number} */ address) => {
            assert.equal(address, FLASH_STATUS);
            return statuses.shift() ?? 0;
        }
    };
    const programmer = makeProgrammer(memory, { flashStatusPolling: true, onFlashPhase: event => phases.push(event) });

    await programmer.write32(0x40022010, 0x42);

    assert.deepEqual(writes, [[0x40022010, 0x42]]);
    assert.equal(phases[0].phase, "erase");
    assert.equal(phases[0].outcome, "complete");
    assert.equal(phases[0].polls, 3);
    assert.equal(phases[0].timeoutMs, 250);
});

test("STM32 flash polling fails closed on controller errors and a busy timeout", async t => {
    await t.test("program errors", async () => {
        const phases = [];
        const memory = {
            write16: async () => {},
            read32: async () => 0x4
        };
        const programmer = makeProgrammer(memory, { flashStatusPolling: true, onFlashPhase: event => phases.push(event) });

        await assert.rejects(writeHalfword(programmer), /FLASH_SR error flags 0x4/);
        assert.equal(phases[0].outcome, "error");
        assert.equal(phases[0].flashSr, 0x4);
    });

    await t.test("program remains busy", async () => {
        const phases = [];
        let polls = 0;
        const memory = {
            write16: async () => {},
            read32: async () => { polls++; return 1; }
        };
        const programmer = makeProgrammer(memory, { flashStatusPolling: true, onFlashPhase: event => phases.push(event) });

        await assert.rejects(writeHalfword(programmer), /STM32 flash program timed out after 50 ms/);
        assert.ok(polls > 0);
        assert.equal(phases[0].outcome, "timeout");
        assert.equal(phases[0].flashSr, 1);
        assert.equal(phases[0].timeoutMs, 50);
    });
});

test("STM32 flash polling can be enabled by environment and explicitly disabled", async t => {
    const previous = process.env.CORTEX_PROBE_STM32_FLASH_POLL;
    process.env.CORTEX_PROBE_STM32_FLASH_POLL = "1";
    try {
        let statusReads = 0;
        const progress = [];
        const memory = {
            write16: async () => {},
            read32: async () => { statusReads++; return 0; }
        };
        const programmer = makeProgrammer(memory, {}, event => progress.push(event));
        for (let index = 0; index < 512; index++) await writeHalfword(programmer);
        assert.equal(statusReads, 512);
        assert.equal(progress.length, 1);
        assert.match(progress[0].message, /512 halfwords, 512 polls/);
    } finally {
        if (previous === undefined) delete process.env.CORTEX_PROBE_STM32_FLASH_POLL;
        else process.env.CORTEX_PROBE_STM32_FLASH_POLL = previous;
    }

    await t.test("explicit false keeps the fixed-delay fallback", async () => {
        let statusReads = 0;
        const memory = {
            write16: async () => {},
            read32: async () => { statusReads++; return 0; }
        };
        const programmer = makeProgrammer(memory, { flashStatusPolling: false });

        await writeHalfword(programmer);

        assert.equal(statusReads, 0);
    });
});