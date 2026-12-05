// @ts-check
"use strict";

import assert from "node:assert/strict";
import test from "node:test";
import { SwdMemory } from "../src/swd.js";

function makeMemory({ batchEnabled = true, corruptReadback = false } = {}) {
    const storage = Buffer.alloc(0x5000);
    const batches = [];
    const fallbackWrites = [];
    const memory = new SwdMemory({});
    memory.batchEnabled = batchEnabled;
    memory.setCsw = async () => {};
    memory.batch = async operations => {
        batches.push(operations);
        let address = operations[0].value;
        for (const operation of operations.slice(1, -1)) {
            assert.equal(operation.ap, true);
            assert.equal(operation.read, false);
            assert.equal(operation.address, 12);
            storage.writeUInt32LE(operation.value, address - 0x20000000);
            address += 4;
        }
        return operations.map(() => 0);
    };
    memory.write32 = async (address, value) => {
        fallbackWrites.push([address, value]);
        storage.writeUInt32LE(value, address - 0x20000000);
    };
    memory.readMemory = async (address, length) => {
        const result = Buffer.from(storage.subarray(address - 0x20000000, address - 0x20000000 + length));
        if (corruptReadback && result.length) result[0] ^= 0xff;
        return result;
    };
    return { memory, storage, batches, fallbackWrites };
}

test("writes a bounded SRAM block in AP batches split at the 1 KiB auto-increment boundary", async () => {
    const fixture = makeMemory();
    const start = 0x200003fc;
    const data = Buffer.alloc(64);
    for (let index = 0; index < data.length; index++) data[index] = index;
    const result = await fixture.memory.write32Block(start, data);

    assert.equal(result.batched, true);
    assert.equal(result.bytes, data.length);
    assert.equal(result.words, 16);
    assert.equal(result.batches, 3);
    assert.deepEqual(fixture.batches.map(batch => batch.length), [3, 16, 3]);
    assert.deepEqual(fixture.storage.subarray(start - 0x20000000, start - 0x20000000 + data.length), data);
    assert.deepEqual(fixture.fallbackWrites, []);
});

test("falls back to verified single-word writes when SWD batches are unavailable", async () => {
    const fixture = makeMemory({ batchEnabled: false });
    const data = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);
    const result = await fixture.memory.write32Block(0x20000100, data);
    assert.equal(result.batched, false);
    assert.equal(result.batches, 0);
    assert.equal(fixture.fallbackWrites.length, 2);
    assert.deepEqual(fixture.storage.subarray(0x100, 0x108), data);
});

test("rejects unsafe address ranges and reports independent readback mismatch", async t => {
    const fixture = makeMemory();
    await t.test("flash destination", async () => {
        await assert.rejects(fixture.memory.write32Block(0x08000000, Buffer.alloc(4)), /bounded SRAM/);
    });
    await t.test("crosses SRAM end", async () => {
        await assert.rejects(fixture.memory.write32Block(0x20004ffc, Buffer.alloc(8)), /bounded SRAM/);
    });
    await t.test("unaligned range", async () => {
        await assert.rejects(fixture.memory.write32Block(0x20000002, Buffer.alloc(4)), /bounded SRAM/);
    });
    const corrupted = makeMemory({ corruptReadback: true });
    await assert.rejects(corrupted.memory.write32Block(0x20000000, Buffer.alloc(4)), /verification failed/);
});