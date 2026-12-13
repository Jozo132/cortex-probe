import { CortexProbe } from "../../host/src/index.js";
import { SwdMemory } from "../../host/src/swd.js";
import { buildModule } from "../../host/tools/build-module.mjs";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { tmpdir } from "node:os";

const [serial,uid,operation] = process.argv.slice(2);
assert.match(serial,/^[a-f0-9]{16}$/i);
assert.match(uid,/^[a-f0-9]{24}$/);
assert(["capture","feedback","stop","fault","uart","spi","pwm","regulator"].includes(operation));
const dir = mkdtempSync(resolve(tmpdir(),"module-"));
const probe = await CortexProbe.connect({serial});
const memory = new SwdMemory(probe);
const routes = {swdio:16,swclk:17,outputs:0};
const mailbox = 0x20000000;
async function identify() {
    await memory.open({clockHz:2000000});
    assert.equal((await memory.read32(0xe0042000)) & 4095,0x410);
    const identity = await memory.readMemory(0x1ffff7e8,12);
    assert.equal([0,4,8].map(i=>identity.readUInt32LE(i).toString(16).padStart(8,"0")).join(""),uid);
    assert.equal(await memory.read32(mailbox),0xa2cafe04);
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
async function execute(name,request,options,patch) {
    const file = resolve(dir,name+".module");
    const {loadAddress} = await probe.modules.capabilities();
    buildModule(resolve(import.meta.dirname,"../examples",name+".json"),file,loadAddress);
    const model = await probe.modules.install(readFileSync(file));
    await passive();
    if (request) await memory.write32(mailbox+4,request);
    const run = await model.start({periodUs:5000,...options});
    let status;
    try {
        if (patch) await run.patch(patch);
        if (operation === "fault") {
            await delay(50);
            assert.equal((await run.status()).state,"running");
            await run.send(1);
            await delay(50);
        } else await delay(operation === "stop" ? 70 : options.iterations*5 + 80);
    } finally { status = await run.stopAndVerifyRelease(); }
    const results = await run.snapshot(), metrics = await run.metrics();
    const events = (await run.drain()).events;
    console.log({name,request,status,results,metrics,records:events.length});
    await passive();
    if (operation === "fault") {
        assert.equal(status.state,"failed");
        assert.equal(status.error,"module");
        assert(status.samplesProcessed > 0);
        const next = await model.start({...options,periodUs:5000,iterations:5});
        await delay(60);
        assert.equal((await next.stopAndVerifyRelease()).state,"done");
        await passive();
    } else assert.equal(status.state,operation === "stop"?"stopped":"done");
    assert.equal(status.overruns,0);
    if (patch) assert.equal(metrics.appliedTick,BigInt(patch.tick));
    if (request) {
        const state = await memory.readMemory(mailbox,20);
        assert.equal(state.readUInt32LE(8),request);
        const generated = state.readUInt32LE(12), observed = state.readUInt32LE(16);
        console.log({generated,observed});
        if (request < 3) {
            assert.equal(metrics.dropped,0);
            assert.equal(results.first_rises,request===1?6:10);
            assert.equal(results.second_rises,request===1?1:0);
            assert.equal(results.first_rises,generated);
            const first = events.filter(e=>e.type===1 || e.type===2);
            assert.equal(first.length,2*generated);
            const highs = [];
            for (let i=0;i<first.length;i+=2) {
                assert.equal(first[i].type,2);
                assert.equal(first[i+1].type,1);
                highs.push(first[i+1].value-first[i].value);
            }
            console.log({highs});
            if (request===1) {
                assert.equal(events[0].type,4);
                assert.equal(events.at(-1).type,3);
                console.log({setupUs:first[0].value-events[0].value});
            }
        } else if (request===3) {
            assert.equal(observed,8);
            assert.equal(results.feedback,8);
            assert.equal(results.error,0);
            assert.equal(results.invalid,0);
        } else if (request===5) {
            assert.equal(results.errors,0);
            assert.equal(results.received,1);
            assert.equal(results.last,165);
            assert.equal(observed,90);
            assert.equal(generated,1);
        } else if (request===6) {
            assert.equal(results.errors,0);
            assert.equal(results.last,255);
            assert.equal(observed,165);
            assert.equal(generated,8);
        } else if (request===7) {
            assert(Math.abs(generated-1000)<50 && Math.abs(observed-250)<30);
        } else {
            assert(generated && observed);
            assert(metrics.revision===1);
        }
    }
    await probe.modules.remove();
}
try {
    assert.deepEqual(await probe.system.getPinoutRoutes(),routes);
    await probe.system.setPinout({name:"a2-hil",pads:[10,11,12,13,14,...Array(11).fill(0)]});
    await identify();
    if (operation === "capture") {
        await execute("edges",1,{bindings:{first:0,second:1},iterations:110});
        await execute("edges",2,{bindings:{first:4,second:1},iterations:90});
    } else {
        await memory.close();
        await probe.system.setPinoutRoutes({...routes,outputs:12});
        await identify();
        if (operation==="uart") {
            await execute("uart",5,{bindings:{rx:1,tx:2},parameters:{xor:255},iterations:70});
        } else if (operation==="spi") {
            await execute("spi",6,{bindings:{rx:0,tx:3,sck:2},parameters:{tick:44,word:165},iterations:70});
        } else if (operation==="regulator") {
            await execute("regulator",7,{bindings:{feedback:0,drive:2},iterations:70,
                parameters:{setpoint:5000,kp:100,ki:0,kd:0,imax:5000,filter:500,limit:6000,disturbance:0}},
                {tick:10,values:{setpoint:2500}});
        } else if (operation==="pwm") {
            await execute("pwm",7,{bindings:{out:2},parameters:{duty:2500},iterations:70});
        } else if (operation==="stop" || operation==="fault") {
            await execute("digital",0,{bindings:{input:0,output:2},parameters:{invert:1},iterations:100});
        } else {
            await execute("axis",3,{bindings:{step:0,direction:1,a:2,b:3},iterations:200,
                parameters:{kp:1,kd:0,friction:1,load:0,inertia:1,min_width:5000,min_setup:5000,min_hold:5000}},
                {tick:72,values:{load:-10}});
            await execute("heater",4,{bindings:{heater:0,sensor:2},iterations:260,
                parameters:{ambient:20000,power:2000,cooling:20,disturbance:0,trip:50000,hysteresis:3000}},
                {tick:130,values:{disturbance:-200}});
        }
    }
} finally {
    try {
        await memory.close();
        await probe.system.setPinoutRoutes(routes);
        await passive();
    } finally {
        await probe.close();
        rmSync(dir,{recursive:true,force:true});
    }
}
