// @ts-check
"use strict";

import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

/** @param {import('../src/index.js').CortexProbe} probe */
export async function captureResult(probe) {
    for (let attempt = 0; attempt < 200; attempt++) {
        const status = await probe.capture.status();
        if (status.state !== "running") return status;
        await delay(10);
    }
    throw new Error("Capture did not finish in time");
}

/** @param {import('../src/index.js').CortexProbe} probe */
export async function checkPackedCapture(probe) {
    const { capacityWords } = await probe.capture.limits();
    const results = [];
    for (const width of [1, 2, 4, 8, 16]) {
        for (const hz of [100000, 1000000, 20000000]) {
            const count = 4097, perWord = 32 / width, words = Math.ceil(count / perWord), mask = (1 << width) - 1;
            await probe.safety.keepalive();
            await probe.capture.start({ hz, count, width, mode: 5 });
            const status = await captureResult(probe);
            assert.equal(status.state, "done");
            assert.equal(status.count, count);
            assert.equal((await probe.capture.limits()).width, width);
            for (let offset = 0; offset < words; offset += 64) {
                const block = await probe.capture.readPacked(offset, Math.min(64, words - offset));
                for (let wordOffset = 0; wordOffset < block.length / 4; ++wordOffset) {
                    const word = block.readUInt32LE(4 * wordOffset);
                    for (let slot = 0; slot < perWord; ++slot) {
                        const sample = (offset + wordOffset) * perWord + slot;
                        const expected = sample < count ? (words * perWord - 1 - sample) & mask : 0;
                        assert.equal((word >>> (slot * width)) & mask, expected,
                            `Packed capture mismatch: width ${width}, rate ${hz}, sample ${sample}`);
                    }
                }
            }
            assert.deepEqual(await probe.capture.read(count - 3, 3), Array.from({ length: 3 }, (_, index) =>
                (words * perWord - count + 2 - index) & mask));
            results.push({ width, requestedHz: hz, configuredHz: status.sampleHz, count, bytes: 4 * words });
        }
    }
    const boundaries = [];
    for (const width of [1, 2, 4, 8, 16]) {
        const perWord = 32 / width, mask = (1 << width) - 1;
        for (const [hz, count] of [[10000, 257], [20000000, Math.min(65535, capacityWords * perWord)]]) {
            const words = Math.ceil(count / perWord);
            await probe.safety.keepalive();
            await probe.capture.start({ hz, count, width, mode: 5 });
            const status = await captureResult(probe);
            assert.equal(status.state, "done");
            assert.equal(status.count, count);
            for (let offset = 0; offset < words; offset += 64) {
                if (offset % 512 === 0) await probe.safety.keepalive();
                const block = await probe.capture.readPacked(offset, Math.min(64, words - offset));
                for (let wordOffset = 0; wordOffset < block.length / 4; ++wordOffset) {
                    const word = block.readUInt32LE(4 * wordOffset);
                    for (let slot = 0; slot < perWord; ++slot) {
                        const sample = (offset + wordOffset) * perWord + slot;
                        assert.equal((word >>> (slot * width)) & mask,
                            sample < count ? (words * perWord - 1 - sample) & mask : 0);
                    }
                }
            }
            boundaries.push({ width, requestedHz: hz, configuredHz: status.sampleHz, count, bytes: 4 * words });
        }
    }
    const sparse = [];
    for (const [width, mask] of [[8, 0xa5], [16, 0x8001]]) {
        const count = 129, perWord = 32 / width, words = Math.ceil(count / perWord);
        await probe.safety.keepalive();
        await probe.capture.start({ hz: 1000000, count, width, mask, mode: 5 });
        assert.equal((await captureResult(probe)).state, "done");
        for (let offset = 0; offset < words; offset += 64) {
            const block = await probe.capture.readPacked(offset, Math.min(64, words - offset));
            for (let wordOffset = 0; wordOffset < block.length / 4; ++wordOffset) {
                const word = block.readUInt32LE(4 * wordOffset);
                for (let slot = 0; slot < perWord; ++slot) {
                    const sample = (offset + wordOffset) * perWord + slot;
                    assert.equal((word >>> (slot * width)) & ((1 << width) - 1),
                        sample < count ? (words * perWord - 1 - sample) & mask : 0);
                }
            }
        }
        assert.deepEqual(await probe.capture.read(126, 3), Array.from({ length: 3 }, (_, index) =>
            (words * perWord - 127 - index) & mask));
        sparse.push({ width, mask, count });
    }
    let rle = null;
    if ((await probe.system.capabilities()).captureRle) {
        await probe.capture.start({ hz: 20000000, count: 4097, width: 16, mode: 5 });
        assert.equal((await captureResult(probe)).state, "done");
        const countdown = await probe.capture.readRle(4033);
        assert.equal(countdown.nextOffset, 4097);
        assert.deepEqual(countdown.runs, Array.from({ length: 64 }, (_, index) => ({ length: 1, value: 64 - index })));
        const count = 4100;
        await probe.capture.start({ hz: 1000000, count, width: 8, mode: 3 });
        assert.equal((await captureResult(probe)).state, "done");
        let chunks = 0;
        for (let offset = 0; offset < count; ++chunks) {
            const block = await probe.capture.readRle(offset);
            const length = Math.min(1024, count - offset);
            assert.deepEqual(block.runs, [{ length, value: 21 }]);
            assert.equal(block.nextOffset, offset + length);
            offset = block.nextOffset;
        }
        rle = { constantSamples: count, constantChunks: chunks, countdownRuns: countdown.runs.length };
    }
    return { capacityWords, results, boundaries, sparse, rle, internalOnly: true, electricalVerification: false };
}