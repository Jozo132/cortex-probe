import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { CortexProbe } from "../../host/src/index.js";
import { buildModule } from "../../host/tools/build-module.mjs";

const serial = process.argv[2];
const connect = () => CortexProbe.connect({serial});
let probe = await connect();
const dir = mkdtempSync(resolve(tmpdir(),"recovery-"));
const options = {parameters:{increment:1},periodUs:5000};
try {
    await probe.safety.observe(5000);
    const {loadAddress} = await probe.modules.capabilities();
    const file = resolve(dir,"counter.module");
    buildModule(resolve(import.meta.dirname,"../examples/counter.json"),file,loadAddress);
    const model = await probe.modules.install(readFileSync(file));
    const run = await model.start({...options,renewMs:500});
    try {
        await delay(32000);
        const metrics = await run.metrics();
        console.log(metrics);
        assert(metrics.tick > 6000n);
        assert.equal((await run.status()).state,"running");
        assert(metrics.dropped > 0);
    } finally { assert.equal((await run.stopAndVerifyRelease()).state,"stopped"); }
    assert.equal((await run.snapshot()).count, Number((await run.metrics()).tick)+10);
    await probe.safety.observe(250);
    const expired = await model.start(options);
    await delay(400);
    await assert.rejects(probe.safety.keepalive());
    await probe.safety.observe(5000);
    const ended = await expired.status();
    assert(["stopped","timeout"].includes(ended.state));
    assert.equal(ended.releaseFailed,false);
    console.log("Expired",ended);
    const halted = await model.start(options);
    await delay(50);
    await probe.safety.stop();
    await assert.rejects(probe.safety.observe());
    await probe.safety.recover();
    await probe.safety.observe();
    assert.equal((await halted.stopAndVerifyRelease()).state,"stopped");
    const interrupted = await model.start(options);
    await delay(50);
    await probe.close();
    await delay(100);
    probe = await connect();
    await probe.safety.observe();
    const status = await probe.macros.poll(interrupted.id);
    assert.equal(status.state,"stopped");
    assert.equal(status.releaseFailed,false);
    const last = await probe.modules.start({...options,iterations:10});
    await delay(100);
    assert.equal((await last.stopAndVerifyRelease()).state,"done");
    assert.equal((await last.snapshot()).count,20);
    await probe.modules.remove();
    console.log("STOP, disconnect and restart passed");
} finally {
    await probe.close();
    rmSync(dir,{recursive:true,force:true});
}
