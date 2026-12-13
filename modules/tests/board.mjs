import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { CortexProbe } from "../../host/src/index.js";
import { buildModule } from "../../host/tools/build-module.mjs";

const probe = await CortexProbe.connect({serial: process.argv[2]});
const dir = mkdtempSync(resolve(tmpdir(), "board-"));
try {
    await probe.safety.observe(5000);
    const {loadAddress} = await probe.modules.capabilities();
    const image = resolve(dir, "test.module");
    buildModule(resolve(import.meta.dirname, "../examples/counter.json"), image, loadAddress);
    const counter = await probe.modules.install(readFileSync(image));
    const options = {periodUs: 5000, parameters: {increment: 1}};
    const once = await counter.start({...options, mode: "once"});
    await delay(50);
    assert.equal((await once.stopAndVerifyRelease()).state, "done");
    assert.deepEqual(await once.snapshot(), {count:11, messages:0});
    await probe.safety.observe(500);
    const run = await counter.start({...options, renewMs: 100});
    try {
        await delay(1250);
        const first = await run.metrics();
        assert(first.tick > 200n);
        await run.patch({values:{increment:3}, tick:first.tick + 20n});
        await assert.rejects(run.patch({values:{increment:4}, revision:0}));
        await run.send(77);
        await delay(200);
        const metrics = await run.metrics();
        assert.equal(metrics.appliedTick, first.tick + 20n);
        assert.equal(metrics.revision, 1);
        assert(metrics.dropped > 0);
        assert.equal((await run.snapshot()).messages, 1);
        const {events} = await run.drain();
        assert.equal(events[0].value, 11);
        console.log(metrics);
    } finally { console.log(await run.stopAndVerifyRelease()); }
    const final = await run.metrics();
    assert.equal((await run.snapshot()).count, Number(10n + final.tick * 3n - final.appliedTick * 2n));
    await probe.safety.observe(5000);
    const profile = await counter.start({...options,iterations:90});
    try {
        const applied = await profile.sequence([{tick:20,values:{increment:2}},
            {tick:50,values:{increment:4}}]);
        assert.deepEqual(applied.map(a=>a.tick),[20n,50n]);
        await delay(350);
        assert.equal((await profile.snapshot()).count,250);
        console.log(applied);
    } finally { await profile.stopAndVerifyRelease(); }
    await probe.modules.remove();
} finally {
    await probe.safety.release().catch(() => {});
    await probe.close();
    rmSync(dir, {recursive:true, force:true});
}
