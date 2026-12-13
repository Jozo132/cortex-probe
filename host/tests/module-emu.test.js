import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { buildModule } from "../tools/build-module.mjs";
import { replayModule } from "../src/module-emu.js";

const path = resolve(import.meta.dirname,"../../tools/cortex-emu/wasm/dist/cortex_emu.wasm");
const skip = !existsSync(path) && "Build Cortex-emu WASM first";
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
