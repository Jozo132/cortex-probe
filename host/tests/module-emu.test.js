import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { buildModule } from "../tools/build-module.mjs";
import { createReplayModel, replayModule } from "../src/module-emu.js";
import { liveExperiment } from "../src/module-live.js";

const path = resolve(import.meta.dirname,"../../tools/cortex-emu/wasm/dist/cortex_emu.wasm");
const skip = !existsSync(path) && "Build Cortex-emu WASM first";
const native = process.env.PROBE_NATIVE_EMU ? createRequire(import.meta.url)(process.env.PROBE_NATIVE_EMU) : undefined;
async function run(name, parameters, trace) {
    const dir = mkdtempSync(resolve(tmpdir(), "replay-"));
    try {
        const image = resolve(dir,"module");
        buildModule(resolve(import.meta.dirname,"../../modules/examples",name+".json"), image, 0x20002000);
        return await replayModule({wasm:readFileSync(path), image:readFileSync(image), periodUs:5000, parameters,trace});
    } finally { rmSync(dir,{recursive:true,force:true}); }
}

test("Thumb GPIO feedback uses logical bit indices and measures widths", {skip}, async () => {
    const {frames} = await run("digital",{invert:0},[{inputs:1},{},{inputs:1,patch:{invert:1}}]);
    assert.deepEqual(frames.map(f => f.outputs),[2,0,0]);
    assert.deepEqual(frames.at(-1).results,{edges:2,high_us:5000,period_us:10000});
});

test("Cortex-emu replay shares the physical experiment lifecycle without claiming hardware timing", {skip}, async () => {
    const dir = mkdtempSync(resolve(tmpdir(), "shared-run-"));
    try {
        const imagePath = resolve(dir,"digital.module");
        buildModule(resolve(import.meta.dirname,"../../modules/examples/digital.json"),imagePath,0x20002000);
        const wasm = readFileSync(path), image = readFileSync(imagePath);
        const trace = [{inputs:1},{},{inputs:1,patch:{invert:1}}];
        const parameters = {invert:0};
        const expected = await replayModule({wasm,image,periodUs:5000,parameters,trace});
        const model = createReplayModel({wasm,image});
        const result = await liveExperiment(model,{periodUs:5000,parameters,trace,
            assertions:[{field:"edges",min:2,max:2},{field:"outputs",stat:"at",tick:1,min:0,max:0}]});
        assert.equal(result.verdict,"pass");
        assert.equal(result.executionContract.timing,"emulated-instructions");
        assert.equal(result.metrics.tick,3n);
        assert.deepEqual(result.frames,expected.frames);
        assert.deepEqual(result.events,expected.events);
        assert.deepEqual(result.results,expected.frames.at(-1).results);
    } finally { rmSync(dir,{recursive:true,force:true}); }
});

test("C++ serial controller and register protocol preserve fragmented requests", {skip}, async () => {
    const {frames} = await run("controller",{override:100},[{rx:Buffer.from("G1 X")},{rx:Buffer.from("1 F600\n")},
        ...Array(25).fill({}),{rx:[63]}]);
    assert.equal(Buffer.from(frames.at(-1).tx).toString(),"<Idle|MPos:1.000,0.000,0.000>\r\n");
    const registers = await run("registers",{identity:42},[{rx:[129]},{rx:[99,1,0,128,55]}]);
    assert.deepEqual(registers.frames[1].tx,[0,99,0,99,1,42]);
});

test("Axis changes quadrature by at most one edge and retains backlog", {skip}, async () => {
    const {frames} = await run("axis",{kp:4,kd:0,friction:1,load:0,inertia:1,min_width:1,min_setup:1,min_hold:1},
        [{inputs:2},{inputs:3},{inputs:2},{inputs:2, patch:{load:500}}]);
    assert.equal(frames[1].results.backlog,3);
    for (let i=1;i<frames.length;++i) assert.notEqual(frames[i].outputs ^ frames[i-1].outputs,12);
    assert.equal(frames.at(-1).results.invalid,0);
});

import { execFileSync } from "node:child_process";
import { closedLoop } from "../src/module-loop.js";
import { stm32f103c8 } from "../src/firmware-profile.js";

async function loop(name,parameters,trace) {
    const dir = mkdtempSync(resolve(tmpdir(),"feedback-"));
    const root = resolve(import.meta.dirname,"../..");
    try {
        const image = resolve(dir,"model.module"), elf = resolve(dir,"target.elf");
        const schema = buildModule(resolve(root,"modules/examples",name+".json"),image,0x20002000);
        execFileSync("arm-none-eabi-gcc",["-mcpu=cortex-m3","-mthumb","-Os","-ffreestanding","-nostdlib",
            "-Wl,--build-id=none","-T","targets/stm32f103c8/experiments/adc1-publication.ld",
            ...(name==="heater"?["-DHEATER"]:[]),"modules/tests/feedback.c","-o",elf],{cwd:root});
        const bindings = Object.fromEntries(schema.endpoints.map((key,i) => [key,{port:0,pin:key==="sensor"?2:i}]));
        return await closedLoop({wasm:readFileSync(path),elf:readFileSync(elf),profile:stm32f103c8,
            bindings,image:readFileSync(image),periodUs:100,parameters,trace,
            beforeSample:({emu,handle,tick}) => emu.cortex_emu_write32(handle,stm32f103c8.mailbox,tick+1)});
    } finally { rmSync(dir,{recursive:true,force:true}); }
}

test("Cortex-M3 waits for encoder feedback from M33 across load change", {skip}, async () => {
    const trace = Array.from({length:60},(_,i)=>i===4?{patch:{load:10}}:i===12?{patch:{load:0}}:{});
    const {frames} = await loop("axis",{kp:1,kd:0,friction:1,load:0,inertia:1,min_width:1,min_setup:1,min_hold:1},trace);
    const steps = frames.filter(f=>f.inputs&1);
    assert.equal(steps.length,8);
    assert(steps.some((f,i)=>i && f.tick-steps[i-1].tick>2));
    assert.equal(frames.at(-1).results.feedback,8);
    assert.equal(frames.at(-1).results.error,0);
    assert.equal(frames.at(-1).revision,2);
});

test("Cortex-M3 gates PWM in response to virtual heater sensor", {skip}, async () => {
    const trace = Array.from({length:200},(_,i)=>i===100?{patch:{disturbance:-200}}:{});
    const {frames} = await loop("heater",{ambient:20000,power:2000,cooling:20,disturbance:0,trip:50000,hysteresis:3000},trace);
    assert(frames.some(f=>f.outputs===2));
    for (let i=1;i<frames.length;++i) if (frames[i-1].outputs) assert.equal(frames[i].inputs,0);
    assert(frames.slice(120).every(f=>f.results.temperature>=45000 && f.results.temperature<=52000));
    assert(frames.slice(120).some(f=>f.inputs));
});

test("Captured offsets retain width across 32-bit rollover", {skip}, async () => {
    const {frames} = await run("edges",{},[{edges:[
        {offsetUs:0,port:0,level:0},{offsetUs:4294967294n,port:0,level:1},
        {offsetUs:4294967318n,port:0,level:0}]}]);
    assert.equal(frames[0].results.first_high,24);
});

test("Bus fixtures replay word batches, errors and PWM updates", {skip}, async () => {
    const uart = await run("uart",{xor:255},[{devices:[{rx:[165,1],errors:2}]}]);
    assert.deepEqual(uart.frames[0].devices[0].tx,[90,254]);
    assert.equal(uart.frames[0].results.errors,2);
    const spi = await run("spi",{tick:1,word:165},[{},{}]);
    assert.deepEqual(spi.frames[1].devices[0].tx,[165]);
    const pwm = await run("pwm",{duty:2500},[{}, {patch:{duty:5000}}]);
    assert.deepEqual(pwm.frames.map(f=>f.devices[0].duty),[2500,5000]);
});

test("Encoder ramps through zero and preserves the index during reversal", {skip}, async () => {
    const {frames} = await run("encoder",{initial:0,speed:1000,accel:1000,cpr:4},
        [{},{},{},{},{patch:{speed:-1000}},{}]);
    assert.deepEqual(frames.map(f=>f.outputs),[1,3,2,4,4,2]);
    assert.equal(frames.at(-1).results.position,3);
});

test("Stepper takes up backlash and reports travel and load faults", {skip}, async () => {
    const {frames} = await run("stepper",{angle:1800,microsteps:2,accel:1000,inertia:1,
        friction:0,load:0,backlash:1,travel:1},
        [{inputs:3},{},{inputs:3},{},{inputs:1},{},{inputs:1},{},{inputs:1,patch:{load:1000}}]);
    assert.equal(frames[0].results.angle_mdeg,900);
    assert.equal(frames[2].outputs & 16,16);
    assert.equal(frames[4].results.position,1);
    assert.equal(frames[6].results.position,0);
    assert.equal(frames[8].results.missed,2);
});

test("Motor RL rise, torque and counter-voltage use signed fixed point", {skip}, async () => {
    const {frames} = await run("motor",{voltage:12000,resistance:1000,inductance:5000,constant:10,
        inertia:100,friction:1,load:0,cpr:1000},[{inputs:3},{inputs:3},{inputs:1}]);
    assert.equal(frames[0].results.current,6000);
    assert.equal(frames[0].results.velocity,2999);
    assert.equal(frames[1].results.current,8985);
    assert.ok(frames[2].results.current<0);
});

test("Regulator prevents windup, filters derivative and applies live limits", {skip}, async () => {
    const {frames} = await run("regulator",{setpoint:5000,kp:100,ki:50,kd:0,imax:5000,
        filter:500,limit:6000,disturbance:0},[{}, {message:4000},{message:4000,patch:{imax:100,ki:0}}]);
    assert.deepEqual(frames.map(f=>f.devices[0].duty),[6000,1500,1100]);
    assert.deepEqual(frames.map(f=>f.results.integral),[0,500,100]);
    assert.equal(frames[0].results.derivative,2500);
});

test("VCP S-curve accepts fragments, rejects malformed motion and checks feedback", {skip}, async () => {
    const params = {controller:1,load:0,width_us:40,trip:100};
    const trace = [{rx:Buffer.from("G2 X1 F60\nG21 G91 G1 X")},{rx:Buffer.from("-0.20 F30\n")},
        ...Array.from({length:155},()=>({}))];
    const {frames} = await run("mirror",params,trace);
    assert.equal(Buffer.from(frames.flatMap(f=>f.tx)).toString(),"error\r\nok\r\n");
    const wave = frames.flatMap(f=>f.transitions);
    const rises = wave.filter(f=>f.outputs & 4);
    assert.equal(rises.length,20);
    assert.equal(frames.at(-1).results.command,-20);
    assert.equal(frames.at(-1).results.peak,20);
    for (const [i,f] of rises.entries()) {
        assert.equal(f.outputs,4);
        assert.equal(wave[2*i+2].cycle-f.cycle,240n);
        const u=Number(f.cycle-wave[0].cycle)/4500000;
        const x=20*u**3*(10-15*u+6*u*u);
        assert(Math.abs(x-i-0.5)<0.002);
    }
    const fault = await run("mirror",{...params,trip:2,width_us:10000},trace);
    const stopped = fault.frames.flatMap(f=>f.transitions);
    assert.equal(stopped.at(-1).outputs,0);
    assert.equal(stopped.at(-1).cycle-stopped.at(-2).cycle,60000n);
    assert.equal(fault.frames.at(-1).results.pulses,3);
    assert.equal(fault.frames.at(-1).results.alarm,1);
});

test("Mirror driver retains a burst and serializes signed feedback", {skip}, async () => {
    const edges = Array.from({length:12},(_,i)=>({offsetUs:100+i*24,port:0,level:1-(i%2)}));
    const {frames} = await run("mirror",{controller:0,load:500,width_us:40,trip:20},
        [{},{edges},...Array.from({length:12},()=>({}))]);
    const r=frames.at(-1).results;
    assert.equal(r.command,-6);
    assert.equal(r.feedback,-6);
    assert.equal(r.min_high,24);
    assert.equal(r.lag_or_period,48);
    assert(r.peak>=5);
    const wave = frames.flatMap(f=>f.transitions);
    assert(wave.length>=6);
    for (let i=1;i<wave.length;++i) assert.notEqual(wave[i].outputs ^ wave[i-1].outputs,12);
});

test("DMA emits a whole 500 kHz burst between callbacks and reports delivered counts", {skip}, async () => {
    const {frames} = await run("mirror",{controller:1,load:0,width_us:1,trip:100},
        [{rx:Buffer.from("G1 X0.80 F300000\n")},...Array.from({length:15},()=>({}))]);
    const wave = frames.flatMap(f=>f.transitions);
    assert.equal(wave.length,161);
    assert.equal(wave[0].outputs,8);
    assert.equal(frames.at(-1).results.pulses,80);
    assert.equal(frames.at(-1).results.lag_or_period,0);
    assert.equal(frames.find(f=>f.transitions.length===1).results.command,0);
    for (let i=1;i<wave.length;i+=2) {
        assert.equal(wave[i].outputs,12);
        assert.equal(wave[i+1].outputs,8);
        assert.equal(wave[i+1].cycle-wave[i].cycle,6n);
    }
    assert.equal(wave[81].cycle-wave[79].cycle,12n);
});

test("One M33 image migrates across recorded GPIO fixtures without resetting parameters", {skip},async()=>{
    const directory = mkdtempSync(resolve(tmpdir(),"route-trace-"));
    try {
        const file = resolve(directory,"digital.module");
        buildModule(resolve(import.meta.dirname,"../../modules/examples/digital.json"),file,0x20002000);
        const profile = (name,input,output)=>({
            boardProfile:{name:"board",version:1,revision:1,channels:{
                sensor:{gpio:input,exposed:true,reserved:false,directions:["input"]},
                relay:{gpio:output,exposed:true,reserved:false,directions:["output"]}}},
            targetProfile:{name,version:1,revision:1,identity:name,family:"virtual",package:"QFN",
                pads:{A:{directions:["output"]},B:{directions:["input"]}}},
            fixture:{name,version:1,revision:1,board:"board",target:name,connections:{
                sensor:{targetPad:"A",fixed:true,inverted:false},relay:{targetPad:"B",fixed:true,inverted:false}}},
            routeCapabilities:{version:1,digital:true,maxPorts:8,gpioMask:0xffffffff}
        });
        const routing = profile("first",8,15), next = profile("second",17,31);
        const backend = {wasm:readFileSync(path),image:readFileSync(file),periodUs:5000,parameters:{invert:0},routing};
        const trace = [{gpioInputs:256},{gpioInputs:0,patch:{invert:1}},
            {gpioInputs:0,rebind:{revision:0,routing:next}},{gpioInputs:131072}];
        const {frames} = await replayModule({...backend,trace});
        assert.deepEqual(frames.map(f=>f.gpioOutputs),[32768,32768,2147483648,0]);
        assert.deepEqual(frames.map(f=>f.routeRevision),[0,0,1,1]);
        assert.equal(frames.at(-1).revision,1);
        assert.equal(frames.at(-1).results.edges,2);
        assert.equal(frames.at(-1).fixture.name,"second");
        const switched = await replayModule({...backend,trace:[{gpioInputs:0},
            {gpioInputs:131072,rebind:{revision:0,routing:next}}]});
        assert.equal(switched.frames[1].results.edges,0);
        assert.equal(switched.frames[1].gpioOutputs,2147483648);
        await assert.rejects(replayModule({...backend,trace:[...trace,trace[2]]}),/Stale replay/);
    } finally { rmSync(directory,{recursive:true,force:true}); }
});

test("M33 stream drains multiple timestamp batches and rejects a lapped input ring", {skip},async()=>{
    const params={controller:0,load:0,width_us:1,trip:1000};
    const edges=Array.from({length:640},(_,i)=>({port:0,level:1-(i%2),ticks:5+4*i}));
    const {frames}=await run("mirror",params,[{edges}]);
    assert.equal(frames[0].results.pulses,320);
    await assert.rejects(run("mirror",params,[{edges:[...edges,...edges]}]),/overflow/);
});

test("M33 PWM state follows a route change to another slice", {skip},async()=>{
    const directory=mkdtempSync(resolve(tmpdir(),"pwm-route-"));
    try {
        const file=resolve(directory,"pwm.module");
        buildModule(resolve(import.meta.dirname,"../../modules/examples/pwm.json"),file,0x20002000);
        const routing = gpio => ({
            boardProfile:{name:"board",version:1,revision:1,channels:{
                signal:{gpio,exposed:true,reserved:false,directions:["output"]}}},
            targetProfile:{name:"timer",version:1,revision:1,identity:"timer",family:"virtual",package:"QFN",
                pads:{A:{directions:["input"]}}},
            fixture:{name:"fixture",version:1,revision:gpio,board:"board",target:"timer",connections:{
                signal:{targetPad:"A",fixed:true,inverted:false}}}
        });
        const {frames}=await replayModule({wasm:readFileSync(path),image:readFileSync(file),periodUs:5000,
            parameters:{duty:2500},routing:routing(2),trace:[{},{rebind:{revision:0,routing:routing(6)}},
                {patch:{duty:4000}}]});
        assert.deepEqual(frames.map(f=>f.devices[0].duty),[2500,2500,4000]);
        assert.deepEqual(frames.map(f=>f.routeRevision),[0,1,1]);
        assert.deepEqual(frames.map(f=>f.fixture.revision),[2,6,6]);
    } finally { rmSync(directory,{recursive:true,force:true}); }
});

test("Loaded motor keeps its trajectory and encoder phase across ten routing revisions",{skip},async()=>{
    const directory=mkdtempSync(resolve(tmpdir(),"motor-route-"));
    try {
        const file=resolve(directory,"motor.module");
        buildModule(resolve(import.meta.dirname,"../../modules/examples/motor.json"),file,0x20002000);
        const parameters={voltage:12000,resistance:2000,inductance:200,constant:20,inertia:100,
            friction:30,load:50000,cpr:10000};
        const channels={},pads={},connections={};
        for(let i=0;i<4;i++) {
            channels["D"+i]={gpio:i,exposed:true,reserved:false,directions:[i<2?"input":"output"]};
            pads["PA"+i]={directions:[i<2?"output":"input"],position:i+10};
            connections["D"+i]={targetPad:"PA"+i,fixed:true,inverted:false};
        }
        const routing = swap=>({
            boardProfile:{name:"board",version:1,revision:1,channels},
            targetProfile:{name:"chip",version:1,revision:1,identity:"chip",family:"virtual",package:"QFN",pads},
            fixture:{name:"loop",version:1,revision:1,board:"board",target:"chip",connections},
            bindings:swap?{pwm:"D1",dir:"D0",a:"D3",b:"D2"}:{pwm:"D0",dir:"D1",a:"D2",b:"D3"}
        });
        const trace=Array.from({length:120},(_,i)=>i===15?{patch:{load:60000}}:{});
        const backend={wasm:readFileSync(path),image:readFileSync(file),periodUs:5000,parameters,trace};
        const reference=await replayModule(backend);
        for(let i=0;i<10;i++) {
            const tick=32+i*8;
            assert.equal(reference.frames[tick-1].outputs,0);
            trace[tick].rebind={revision:i,routing:routing(!(i%2))};
        }
        const {frames}=await replayModule({...backend,routing:routing(false)});
        if (native) assert.deepEqual((await replayModule({...backend,wasm:undefined,native,routing:routing(false)})).frames,frames);
        assert.deepEqual(frames.map(f=>f.results),reference.frames.map(f=>f.results));
        assert.equal(frames.at(-1).routeRevision,10);
        assert.deepEqual(frames.at(-1).results,{current:1927,velocity:-193590,position:-111329,backlog:-111209});
    } finally { rmSync(directory,{recursive:true,force:true}); }
});

if (native) test("Native M33 backend owns each instance and runs the same logical experiment",async()=>{
    const h=native.cortex_emu_create();
    assert.throws(()=>native.cortex_emu_step({}),/handle/);
    native.cortex_emu_destroy(h);
    assert.throws(()=>native.cortex_emu_step(h),/handle/);
    const dir=mkdtempSync(resolve(tmpdir(),"native-module-"));
    try {
        const file=resolve(dir,"digital.module");
        buildModule(resolve(import.meta.dirname,"../../modules/examples/digital.json"),file,0x20002000);
        const image=readFileSync(file);
        const options={periodUs:5000,parameters:{invert:0},trace:[{inputs:1},{},{inputs:1,patch:{invert:1}}]};
        const result=await liveExperiment(createReplayModel({native,image}),options);
        assert.equal(result.executionContract.kind,"cortex-emu-native");
        assert.deepEqual(result.results,{edges:2,high_us:5000,period_us:10000});
        if (!skip) assert.deepEqual(result.frames,(await replayModule({...options,wasm:readFileSync(path),image})).frames);
    } finally { rmSync(dir,{recursive:true,force:true}); }
});

test("Named digital nets sample captures, delayed feedback and generators with one owner",{skip},async()=>{
    const {captureModuleInputs}=await import("../src/module-signals.js");
    const dir=mkdtempSync(resolve(tmpdir(),"module-signals-"));
    try {
        const file=resolve(dir,"digital.module");
        buildModule(resolve(import.meta.dirname,"../../modules/examples/digital.json"),file,0x20002000);
        const options={image:readFileSync(file),wasm:readFileSync(path),periodUs:5000,
            parameters:{invert:1},trace:[{},{},{}]};
        const seen=[];
        const run=(input,overrides={})=>replayModule({...options,signals:{sources:{input},
            sinks:{output:event=>seen.push(event.value)}},...overrides});
        const config={count:5,signals:[{name:"input",pin:3}]};
        const capture=async()=>({state:"done",sampleHz:400,samples:[0,0,8,8,0]});
        const {sources}=await captureModuleInputs({ioSession:{capture}},config);
        const recorded=await run(sources.input);
        assert.deepEqual(await run(({tick})=>tick%2),recorded);
        assert.deepEqual(await run({feedback:"output",initial:0}),recorded);
        assert.deepEqual(seen,[1,0,1,1,0,1,1,0,1]);
        await assert.rejects(run({samples:[1]}),/missing sample/);
        await assert.rejects(run({samples:[1],sampleHz:201}),/interval/);
        await assert.rejects(run({feedback:"input",initial:1}),/output endpoint/);
        await assert.rejects(run(()=>0,{trace:[{inputs:1}]}),/ownership/);
        await assert.rejects(captureModuleInputs({ioSession:{capture:async()=>({state:"overflow"})}},config),/overflow/);
    } finally { rmSync(dir,{recursive:true,force:true}); }
});

test("One servo image decodes physical edges and publishes quadrature across fixtures",{skip},async t=>{
    const dir=mkdtempSync(resolve(tmpdir(),"route-servo-"));
    try {
        const file=resolve(dir,"mirror.module");
        buildModule(resolve(import.meta.dirname,"../../modules/examples/mirror.json"),file,0x20002000);
        const image=readFileSync(file);
        const digest=()=>createHash("sha256").update(image).digest("hex");
        const hash=digest();
        t.diagnostic("Servo image SHA-256 "+hash);
        const options={image,wasm:readFileSync(path),periodUs:5000,
            parameters:{controller:0,load:500,width_us:40,trip:20}};
        let reference;
        for (const pins of [[0,1,2,3],[1,0,2,3],[0,1,3,2],[0,1,6,7],[1,0,11,4]]) {
            const channels={},pads={},connections={},bindings={};
            const alternate=pins[2]>3, revision=pins[2]+1;
            const target=alternate?"virtualB":"virtualA";
            pins.forEach((gpio,i)=>{
                const id="D"+gpio, pad=(alternate?"PB":"PA")+gpio;
                channels[id]={gpio,exposed:true,reserved:false,directions:[i<2?"input":"output"]};
                pads[pad]={directions:[i<2?"output":"input"],position:10+gpio};
                connections[id]={targetPad:pad,fixed:true,inverted:false};
                bindings[["in0","in1","out0","out1"][i]]=id;
            });
            const routing={bindings,routeCapabilities:{version:1,digital:true,maxPorts:8,gpioMask:65535,splitPair:true},
                boardProfile:{name:"board",version:1,revision,channels},
                targetProfile:{name:target,version:1,revision,identity:target,family:"virtual",package:"QFN",pads},
                fixture:{name:"fixture"+target,version:1,revision,board:"board",target,connections}};
            const edges=Array.from({length:12},(_,i)=>({offsetUs:100+i*24,gpio:pins[0],level:1-i%2}));
            const trace=[{},{edges},...Array.from({length:12},()=>({}))];
            const {frames}=await replayModule({...options,trace,routing});
            const wave=frames.flatMap(f=>f.transitions.map(({cycle,gpioOutputs})=>{
                assert.equal(gpioOutputs & ~((1<<pins[2])|(1<<pins[3])),0);
                return [cycle,((gpioOutputs>>>pins[2])&1)|(((gpioOutputs>>>pins[3])&1)<<1)];
            }));
            assert.equal(frames.at(-1).results.feedback,-6);
            assert.ok(wave.length>=6);
            const observed={wave,results:frames.map(f=>f.results)};
            reference??=observed;
            assert.deepEqual(observed,reference);
            assert.equal(digest(),hash);
        }
    } finally { rmSync(dir,{recursive:true,force:true}); }
});
