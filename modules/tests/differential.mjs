import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { CortexProbe } from "../../host/src/index.js";
import { buildModule } from "../../host/tools/build-module.mjs";
import { replayModule } from "../../host/src/module-emu.js";

const probe = await CortexProbe.connect({serial:process.argv[2]});
const dir = mkdtempSync(resolve(tmpdir(),"thermal-"));
try {
    await probe.safety.observe(5000);
    const {loadAddress} = await probe.modules.capabilities();
    const file = resolve(dir,"thermal.module");
    const {sha256} = buildModule(resolve(import.meta.dirname,"../examples/thermal.json"),file,loadAddress);
    const parameters = {ambient:20000,setpoint:60000,kp:30,ki:1,kd:10,cooling:10,disturbance:0,sensor_rate:250};
    const image = readFileSync(file), periodUs = 5000;
    const wasm = readFileSync(resolve(import.meta.dirname,"../../tools/cortex-emu/wasm/dist/cortex_emu.wasm"));
    const trace = Array.from({length:200},(_,i) => i === 100 ? {patch:{disturbance:-200}} : {});
    const expected = await replayModule({wasm,image,periodUs,parameters,trace});
    const model = await probe.modules.install(image);
    const run = await model.start({periodUs,parameters,iterations:trace.length});
    try {
        await run.patch({values:trace[100].patch,tick:100});
        await delay(1100);
        const metrics = await run.metrics();
        assert.equal(metrics.tick,200n);
        assert.equal(metrics.appliedTick,100n);
        assert.equal(metrics.dropped,0);
        assert.deepEqual(await run.snapshot(),expected.frames.at(-1).results);
        const {events} = await run.drain();
        assert.deepEqual(events.map(({tick,revision,type,value})=>({tick:Number(tick),revision,type,value})),
            expected.events.map(({tick,revision,type,value})=>({tick,revision,type,value})));
        console.log({sha256,metrics,records:events.length,final:await run.snapshot()});
    } finally { assert.equal((await run.stopAndVerifyRelease()).state,"done"); }
    await probe.modules.remove();
} finally {
    await probe.close();
    rmSync(dir,{recursive:true,force:true});
}
