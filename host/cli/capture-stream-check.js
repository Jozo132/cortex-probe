import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { CortexProbe } from "../src/index.js";

const [serial, buildId] = process.argv.slice(2);
assert.match(serial ?? "", /^[\da-f]{16}$/i, "Supply the exact probe serial");
assert.match(buildId ?? "", /^[\da-f]{24}$/i, "Supply the simulation-verified build ID");

const probe = await CortexProbe.connect({ serial });
let authorized = false;
try {
    const identity = await probe.system.info();
    assert.equal(identity.profile, "blackpill-bluepill-profile-a");
    assert.equal(identity.buildId, buildId);
    assert.equal((await probe.system.capabilities()).continuousCapture, true);
    await probe.safety.observe();
    authorized = true;

    const stream = probe.captureStream;
    async function acquire(width, hz, { blocks = 3, durationMs = 0, stall = false, expectOverflow = false } = {}) {
        await probe.safety.keepalive();
        await stream.start({ hz, width, mask: 1 });
        const start = performance.now();
        const latencyMs = [];
        let count = 0, emptyReads = 0, nextInfoBlock = 0;
        let status;
        const mask = width === 1 ? 0xffffffff : Array.from({ length: 32 / width }, (_, index) => 1 << (index * width))
            .reduce((word, bit) => word | bit, 0);
        try {
            while (count < blocks || performance.now() - start < durationMs) {
                assert.ok(performance.now() - start < Math.max(4500, durationMs + 1000), "stream deadline exceeded");
                let block;
                try {
                    if (count === nextInfoBlock) {
                        nextInfoBlock += 16;
                        const commandStarted = performance.now();
                        const info = probe.system.info().then(value => {
                            latencyMs.push(performance.now() - commandStarted);
                            assert.equal(value.buildId, buildId);
                        });
                        [block] = await Promise.all([stream.read(), info]);
                    } else {
                        block = await stream.read();
                    }
                } catch (error) {
                    status = await stream.status();
                    if (expectOverflow && status.state === "overflow") break;
                    throw error;
                }
                if (!block) {
                    ++emptyReads;
                    if (hz <= 25000) await delay(1);
                    continue;
                }
                assert.equal(block.sequence, count++);
                for (let offset = 0; offset < block.packed.length; offset += 4)
                    assert.equal(block.packed.readUInt32LE(offset) & ~mask, 0);
                if (stall) await delay(2);
            }
            const elapsedMs = performance.now() - start;
            if (stall) await delay(80);
            status ??= await stream.status();
            assert.equal(status.blocksRead, count);
            if (stall) {
                assert.equal(status.state, "overflow");
                assert.equal(status.overruns, 1);
                await assert.rejects(() => stream.read());
            } else if (!expectOverflow) {
                assert.equal(status.state, "running");
                assert.equal(status.overruns, 0);
            }
            return { width, hz, configuredHz: status.sampleHz, blocks: count, emptyReads, elapsedMs,
                packedBytesPerSecond: count * 512000 / elapsedMs, samples: count * 4096 / width,
                infoRequests: latencyMs.length, maxInfoLatencyMs: Math.max(...latencyMs), status };
        } finally {
            await stream.cancel();
            assert.equal((await stream.status()).state, "idle");
            assert.equal((await probe.system.info()).buildId, buildId);
        }
    }

    const report = { serial, identity, first: await acquire(16, 10000, { blocks: 1 }),
        hostStall: await acquire(16, 10000, { blocks: 7, stall: true }),
        restarted: await acquire(16, 10000, { blocks: 1 }), widths: [], rates: [] };
    for (const width of [16, 8, 4, 2, 1]) report.widths.push(await acquire(width, 10000));
    for (const hz of [25000, 50000, 100000, 200000])
        report.rates.push(await acquire(16, hz, { blocks: 8, durationMs: 2000, expectOverflow: true }));
    console.log(JSON.stringify(report, null, 2));
} finally {
    try { if (authorized) await probe.safety.release(); }
    finally { await probe.close(); }
}