import { openSerial } from "../../host/src/serial.js";
import { CortexProbe, listProbes } from "../../host/src/index.js";
import { SwdMemory } from "../../host/src/swd.js";
import { buildModule } from "../../host/tools/build-module.mjs";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { tmpdir } from "node:os";

const [serial,uid,...cases] = process.argv.slice(2);
assert.match(serial,/^[a-f0-9]{16}$/i);
assert.match(uid,/^[a-f0-9]{24}$/);
assert(cases.length);
const device = (await listProbes()).find(d=>d.serial===serial);
assert(device?.master && device.tunnel);
const dir = mkdtempSync(resolve(tmpdir(),"module-"));
const probe = await CortexProbe.connect({serial});
const memory = new SwdMemory(probe);
const routes = {swdio:16,swclk:17,outputs:0};
const mailbox = 0x20000000;
async function identify() {
    await memory.open({clockHz:5000000});
    assert.equal((await memory.read32(0xe0042000)) & 4095,0x410);
    const identity = await memory.readMemory(0x1ffff7e8,12);
    assert.equal([0,4,8].map(i=>identity.readUInt32LE(i).toString(16).padStart(8,"0")).join(""),uid);
    assert.equal(await memory.read32(mailbox),0xa2cafe08);
    assert((await memory.read32(0x40022010)) & 128);
    assert.equal((await memory.read32(0x40010818)) & 0x1000c,0x1000c);
    assert.equal((await memory.read32(0x40010800)) & 0xfffff,0x28822);
}
async function passive() {
    for (let pin=0;pin<5;++pin) {
        const status = await probe.gpio.status(pin);
        assert(!status.driver && !status.observers && !status.outputEnabled,JSON.stringify(status));
    }
}

function crossing(i,n) {
    let a=0, b=1;
    for (let j=0;j<32;++j) {
        const u=(a+b)/2;
        if (u**3*(10-15*u+6*u*u) < (i+0.5)/n) a=u;
        else b=u;
    }
    return (a+b)/2;
}
function timing(rises,edges,duration) {
    if (rises.length !== 80) return {};
    const ideal = rises.map((_,i)=>crossing(i,80)*duration);
    const residual = rises.map((r,i)=>r-rises[0]-(ideal[i]-ideal[0]));
    const spans = rises.slice(8).map((r,i)=>r-rises[i]);
    const out = {peakHz8:Math.round(8000000/Math.min(...spans)),maxPhaseUs:Math.ceil(Math.max(...residual.map(Math.abs))),
        rmsPhaseUs:Math.round(Math.sqrt(residual.reduce((a,b)=>a+b*b,0)/80))};
    if (edges.length===80) out.maxLagUs = Math.max(...edges.map((e,i)=>e-rises[i]));
    return out;
}

let policy = false, tunnel, response = "";
async function execute(model,spec) {
    const [periodUs,feed,load=0,sign=1,width=40,trip=100] = spec.split(",").map(Number);
    assert(Number.isInteger(periodUs) && periodUs>=25 && periodUs<=5000);
    assert(Number.isInteger(feed) && feed>=150 && feed<=60000);
    assert(Number.isInteger(load) && load>=0 && load<=2000 && [1,-1].includes(sign));
    assert(Number.isInteger(width) && width>=8 && width<=1000);
    assert(Number.isInteger(trip) && trip>=1 && trip<=2000);
    const duration = Math.ceil(90000000/feed);
    const line = "G21 G90 G1 X"+(sign<0?"-":"")+"0.80 F"+feed;
    const command = Buffer.alloc(48);
    command.write(line);
    for (let i=0;i<48;i+=4) await memory.write32(mailbox+20+i,command.readUInt32LE(i));
    await memory.write32(mailbox+12,load);
    await memory.write32(mailbox+16,width+(trip<<16));
    const pair = [];
    for (const controller of [1,0]) {
        await passive();
        response = "";
        await memory.write32(mailbox+4,controller?1:2);
        let run,status;
        try {
            run = await model.start({periodUs,iterations:Math.ceil((450000+duration)/periodUs),
                bindings:{in0:0,in1:1,out0:2,out1:3},parameters:{controller,load,width_us:width,trip}});
            await delay(30);
            if (controller) await tunnel.write(Buffer.from(line+"\n"));
            await delay(Math.ceil(duration/1000)+310);
            if (controller) await tunnel.write(Buffer.from("?"));
            await delay(140);
        } finally {
            if (run) status = await run.stopAndVerifyRelease();
        }
        const rp = await run.snapshot(), metrics = await run.metrics();
        await passive();
        const ready = await memory.read32(mailbox+8);
        await memory.write32(mailbox+4,0);
        await delay(10);
        const data = await memory.readMemory(mailbox+68,40);
        const fields = ["command","feedback","peak","pulses","errors","backlog","minHigh","minPeriod","maxGap","transitions"];
        const stm = Object.fromEntries(fields.map((k,i)=>[k,data.readInt32LE(i*4)]));
        async function stamps(offset,count) {
            if (!count || count>256) return [];
            const d = await memory.readMemory(mailbox+offset,count*4);
            return Array.from({length:count},(_,i)=>d.readUInt32LE(i*4));
        }
        stm.alarm = stm.errors < 0;
        stm.errors &= 0x7fffffff;
        const times = timing(await stamps(108,stm.pulses),await stamps(1132,stm.transitions),duration);
        const exact = ready===2 && status.state==="done" && !status.overruns && !metrics.dropped &&
            (!controller || response==="ok\r\n<Idle|Cmd:"+80*sign+"|Enc:"+80*sign+"|Peak:"+rp.peak+">\r\n") && rp.pulses===80 && stm.pulses===80 &&
            !rp.invalid && !rp.alarm && !stm.errors && !stm.alarm && stm.transitions===80 &&
            [rp.command,rp.feedback,stm.command,stm.feedback].every(x=>x===80*sign);
        const result = {spec,source:controller?"rp":"stm",exact,ready,state:status.state,
            plannedHz:Math.round(feed*100/60),backlog:controller?rp.lag_or_period:stm.backlog,
            following:controller?rp.peak:stm.peak,
            error:status.error,steps:status.samplesProcessed,maxJitter:Number(metrics.maxJitterUs),
            maxStep:Number(metrics.maxStepUs),response,rp,stm,...times};
        pair.push(result);
        console.log(JSON.stringify(result));
        if (!exact) process.exitCode = 1;
    }
    const [a,b] = pair;
    if (a.exact && b.exact) {
        console.error(spec,"RP minus STM",JSON.stringify({
            peakHz8:a.peakHz8-b.peakHz8,following:a.following-b.following,
            maxPhaseUs:a.maxPhaseUs-b.maxPhaseUs,maxLagUs:a.maxLagUs-b.maxLagUs
        }));
    }
}

try {
    assert.deepEqual(await probe.system.getPinoutRoutes(),routes);
    assert.equal(await probe.system.getReceiverPolicy(),null);
    await probe.system.setPinout({name:"a2-hil",pads:[10,11,12,13,14,...Array(11).fill(0)]});
    await identify();
    await memory.close();
    await probe.system.setReceiverPolicy({channels:12,checks:[
        {kind:"identity",channels:0,address:0xe0042000,mask:4095,expected:0x410},
        {kind:"protection",channels:12,address:0x40022010,mask:128,expected:128},
        {kind:"protection",channels:12,address:0x40010818,mask:0x1000c,expected:0x1000c},
        {kind:"input",channels:12,address:0x40010800,mask:0xfffff,expected:0x28822}
    ]});
    policy = true;
    await probe.system.setPinoutRoutes({...routes,outputs:12});
    await identify();
    const file = resolve(dir,"mirror.module");
    buildModule(resolve(import.meta.dirname,"../examples/mirror.json"),file,(await probe.modules.capabilities()).loadAddress);
    const model = await probe.modules.install(readFileSync(file));
    tunnel = await openSerial(device.tunnel);
    tunnel.onData(bytes=>response+=bytes.toString());
    await delay(50);
    try {
        for (const spec of cases) await execute(model,spec);
    } finally {
        await memory.write32(mailbox+4,0);
        await probe.modules.remove();
    }
} finally {
    try {
        await memory.close();
        if (policy) {
            await probe.system.setPinoutRoutes(routes);
            await probe.system.setReceiverPolicy(null);
            assert.deepEqual(await probe.system.getPinoutRoutes(),routes);
        }
        await passive();
    } finally {
        await tunnel?.close();
        await probe.close();
        rmSync(dir,{recursive:true,force:true});
    }
}
