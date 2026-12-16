import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CortexProbe } from '../src/index.js';
import { SwdMemory } from '../src/swd.js';

const serial = process.argv[2] === '--replay' ? null : process.argv[2];
if (!serial && process.argv[2] !== '--replay')
    throw Error('Usage: node host/cli/mm32-input-sweep.js SERIAL|--replay');
const reference = JSON.parse(readFileSync(new URL('../tests/mm32-input-silicon.json', import.meta.url), 'utf8'));
const model = serial ? null : (await WebAssembly.instantiate(
    readFileSync(new URL('../../tools/cortex-emu/wasm/dist/cortex_emu.wasm', import.meta.url)),
    {env:{cortex_emu_custom_v1:()=>0}}
)).instance.exports;
model?.initialize();
const handle = model?.cortex_emu_create();
if (model) {
    model.cortex_emu_configure(handle,0,0x08000000,16384,0x20000000,2048,8000000);
    assert.ok(model.cortex_emu_set_mm32f0010(handle,1));
    model.cortex_emu_load_flash(handle,0,0x20000800);
    // Match the live fixture's SRAM idle loop and its instruction boundary.
    model.cortex_emu_load_flash(handle,4,0x20000101);
    model.cortex_emu_write32(handle,0x20000100,0xe7fee7fe);
}
const pins = [11,12,3,16,17,1,0,4,5,6,7,8,9,10,15,2];
const pads = [1,2,3,5,6,8,10,11,12,13,14,15,16,17,19,20];
const routes = { swdio:16, swclk:17, outputs:0 };
const a = 0x48000000, b = 0x48000400, debug = 0xe000edf0;
const exti = 0x40010400, syscfg = 0x40010000;
const probe = serial && await CortexProbe.connect({serial});
const memory = probe && new SwdMemory(probe);
const read = addr => memory ? memory.read32(addr) : model.cortex_emu_read32(handle,addr)>>>0;
const write = (addr,value) => memory ? memory.write32(addr,value>>>0) : model.cortex_emu_write32(handle,addr,value);
const release = () => probe?.gpio.release();
function setLevels(mask,value) {
    const ports=[0xffff,0xffff];
    for(const [channel,pin] of pins.entries()){
        if((mask&(1<<channel)) && !(value&(1<<channel))) ports[pin>>4]&=~(1<<(pin&15));
    }
    ports.forEach((levels,port)=>model.cortex_emu_set_gpio_input(handle,port,levels));
}
async function drive(mask,events,{precise=false}={}) {
    if(model){
        for(const {value,dwellUs} of events){
            setLevels(mask,value);
            model.cortex_emu_run(handle,dwellUs*8);
        }
        setLevels(0,0);
    } else if(precise){
        const id=await probe.stimulus.start({mask,events});
        const limit=performance.now()+1000;
        try {
            let state;
            do {
                assert.ok(performance.now()<limit,'Stimulus completion timeout');
                state=await probe.stimulus.status(id);
            } while(state.running);
            assert.equal(state.result,0);
        } catch(error) {
            await probe.stimulus.cancel(id);
            throw error;
        }
    } else {
        await probe.gpio.driveBatch({mask,dwellUs:events[0].dwellUs,values:events.map(event=>event.value)});
    }
}
const driveLevels = (mask,dwellUs,values) => drive(mask,values.map(value=>({value,dwellUs})));
const identities = [{kind:'identity',channels:0,address:0x40013400,mask:0xffffffff,expected:0x8c4350d1}];
const checks = [...identities];
for (const [channel,pin] of pins.entries()) {
    const base=pin>=16?b:a;
    const shift=(pin&7)*4;
    checks.push({kind:'input',channels:1<<channel,address:base+((pin&15)>=8?4:0),
        mask:(15<<shift)>>>0,expected:(8<<shift)>>>0});
    checks.push({kind:'protection',channels:1<<channel,address:base+24,
        mask:0x10000|1<<(pin&15),expected:0x10000|1<<(pin&15)});
}
let armed=false, targetTouched=false;

async function haltAndReset() {
    if(model){ model.cortex_emu_reset(handle); return; }
    await write(debug,0xa05f0003);
    await write(debug+12,1);
    await write(0xe000ed0c,0x05fa0004);
    for(let i=0;i<100;i++) if(await read(debug)&0x20000) return;
    throw Error('Target did not halt on reset');
}

async function setupInputs(af) {
    await haltAndReset();
    await write(0x40021014,(await read(0x40021014))|0x60000);
    const selector=af*0x11111111;
    await write(a+12,0x9fff);
    await write(b+12,3);
    await write(a,0x88888888);
    await write(a+4,((await read(a+4))&0x0ff00000)|0x80088888);
    await write(b,((await read(b))&~255)|0x88);
    await write(a+32,selector);
    await write(a+36,((await read(a+36))&0x0ff00000)|(selector&0xf00fffff));
    await write(b+32,((await read(b+32))&~255)|(selector&255));
    await write(0x4002101c,0x4003000e);
    if(model){
        setLevels(0,0);
        return;
    }
    for (const [base,bits] of [[a,0x9fff],[b,3]]) {
        for(const value of [0x10000|bits,bits,0x10000|bits]) await write(base+24,value);
        await read(base+24);
        assert.equal((await read(base+24))&(0x10000|bits),0x10000|bits);
    }
    await write(0x20000100,0xe7fee7fe);
    for(const [register,value] of [[15,0x20000100],[16,0x01000000],[20,1]]){
        await write(debug+8,value);
        await write(debug+4,0x10000|register);
        for(let i=0;!(await read(debug)&0x10000);i++) assert.ok(i<100);
    }
    await write(debug,0xa05f0001);
    await probe.gpio.receive(0xffff);
}

function frame(value,mask){
    return [mask,0,...Array.from({length:8},(_,bit)=>value&(1<<bit)?mask:0),mask,mask];
}

async function inputRouteMatrix(){
    const found=[];
    const timerRoutes=[], breakRoutes=[];
    let breakInconclusive=0;
    const timerBases=[0x40012c00,0x40000400,0x40014000];
    for(let af=0;af<16;af++){
        await setupInputs(af);
        for(let channel=0;channel<16;channel++){
            const data=[];
            for(const [timer,base] of timerBases.entries()){
                await write(base,0);
                await write(base+40,7);
                await write(base+44,65535);
                await write(base+24,timer===2?1:0x101);
                if(timer!==2) await write(base+28,0x101);
                await write(base+32,timer===2?1:0x1111);
                await write(base+20,1);
                await write(base+16,0);
                await write(base,1);
            }
            for(const value of [0x96,0x69]){
                for(const base of [0x40013800,0x40004400]){
                    await write(base+24,0);
                    await read(base+4);
                    await write(base+32,25);
                    await write(base+28,48);
                    await write(base+24,0x19);
                }
                const mask=1<<channel;
                await driveLevels(mask,50,frame(value,mask));
                const received=[];
                for(const base of [0x40013800,0x40004400]){
                    const status=await read(base+8), isr=await read(base+12), byte=await read(base+4)&255;
                    received.push((status&2)||(isr&2)||byte===value ? byte : null);
                }
                data.push(received);
            }
            for(const [timer,base] of timerBases.entries()){
                const flags=(await read(base+16)>>>1)&(timer===2?1:15);
                if(flags) timerRoutes.push({timer:[1,3,14][timer],af,channel,flags});
            }
            const timer1=timerBases[0], mask=1<<channel;
            await write(timer1+68,0);
            await write(timer1+16,0);
            await write(timer1+68,0x9000);
            const before=await read(timer1+68);
            if(!(before&0x8000)){
                breakInconclusive++;
            } else {
                await driveLevels(mask,100,[mask,0,mask]);
                const status=await read(timer1+16), control=await read(timer1+68);
                if((status&128)||!(control&0x8000)) breakRoutes.push({af,channel,status:status&128,moe:!!(control&0x8000)});
            }
            await write(timer1+68,0);
            for(let uart=0;uart<2;uart++) if(data.some(row=>row[uart]!==null)){
                found.push({uart:uart+1,af,channel,received:data.map(row=>row[uart])});
            }
        }
        // Keep the reservation alive across the full matrix.
        await release();
    }
    if(probe) console.log('UART receive observations, unqualified:',JSON.stringify(found));
    assert.deepEqual(timerRoutes,reference.timerRoutes,'Timer input route matrix');
    assert.deepEqual({routes:breakRoutes,inconclusive:breakInconclusive},reference.break,'External TIM1 break matrix');
    console.log('Timer input: 768 mux points, 7 active routes. External break: 16 conclusive, 240 inconclusive.');

}

async function extiMatrix(){
    await setupInputs(0);
    const rows=[];
    for(const [channel,pin] of pins.entries()){
        const line=pin&15, bit=1<<line, mask=1<<channel;
        const config=syscfg+8+4*(line>>2), shift=4*(line&3);
        await write(config,((await read(config))&~(15<<shift))|((pin>=16?1:0)<<shift));
        for(const rising of [false,true]) for(const enabled of [false,true]){
            await write(exti+8,rising?bit:0);
            await write(exti+12,rising?0:bit);
            await write(exti,enabled?bit:0);
            await write(exti+20,0xffff);
            await write(0xe000e280,0xffffffff);
            await driveLevels(mask,100,[mask,0,mask]);
            const pending=await read(exti+20), irq=await read(0xe000e200);
            rows.push([channel,Number(rising),Number(enabled),pending,irq]);
        }
    }
    await release();
    assert.deepEqual(rows,reference.exti,'EXTI edge and mask matrix');
    console.log('EXTI: 64 matching observations');
}

async function timerIntervals(){
    await setupInputs(1);
    const timer=0x40012c00, mask=1<<11, observations=[];
    for(const divider of [4,8,16,32]) for(const interval of [64,100,200,448]){
        await write(timer,0);
        await write(timer+40,divider-1);
        await write(timer+44,65535);
        await write(timer+24,0x0102);
        await write(timer+32,0x13);
        await write(timer+20,1);
        await write(timer+16,0);
        await write(timer,1);
        await drive(mask,[
            {value:mask,dwellUs:64},{value:0,dwellUs:interval},{value:mask,dwellUs:64},
        ],{precise:true});
        const flags=(await read(timer+16))&6, falling=await read(timer+52), rising=await read(timer+56);
        observations.push({divider,interval,flags,ticks:(rising-falling)&65535});
    }
    await release();
    assert.equal(observations.length,reference.intervals.length);
    for(const [i,{divider,interval,flags,ticks}] of observations.entries()){
        const expected=reference.intervals[i];
        assert.deepEqual({divider,interval,flags},{divider:expected.divider,interval:expected.interval,flags:expected.flags});
        assert.ok(Math.abs(ticks-expected.ticks)<=1,'Timer interval differs by more than one count');
    }
    console.log('Timer intervals: 16 matches within one count');
}

async function powerReset(){
    await haltAndReset();
    const rcc=0x40021000, pwr=0x40007000, bit=1<<28;
    await write(rcc+28,bit);
    await write(pwr,3);
    const before=await read(pwr);
    await write(rcc+16,bit);
    const asserted=await read(rcc+16);
    await write(rcc+16,0);
    const after=await read(pwr);
    assert.deepEqual({before,asserted,after},reference.powerReset,'PWR reset control retention');
    console.log('PWR reset control retention: match');
}

try {
    if(probe){
        assert.deepEqual(await probe.system.getPinoutRoutes(),routes);
        assert.deepEqual((await probe.system.getPinout()).pads,pads);
        assert.equal(await probe.system.getReceiverPolicy(),null);
        await memory.open({clockHz:2000000});
        assert.equal(await read(0x40013400),0x8c4350d1);
        await memory.close();
        await probe.system.setReceiverPolicy({channels:0xffff,checks});
        armed=true;
        await probe.system.setPinoutRoutes({...routes,outputs:0xffff});
        await memory.open({clockHz:2000000});
        targetTouched=true;
    }
    await inputRouteMatrix();
    await extiMatrix();
    await timerIntervals();
    await powerReset();
} finally {
    if(model) model.cortex_emu_destroy(handle);
    if(probe) try {
        if(targetTouched){
            await write(debug+12,0);
            await write(0xe000ed0c,0x05fa0004);
        }
    } finally {
        try {
            await memory.close();
            if(armed){
                await probe.system.setPinoutRoutes(routes);
                await probe.system.setReceiverPolicy(null);
            }
            for(let pin=0;pin<16;pin++){
                const state=await probe.gpio.status(pin);
                assert.ok(!state.driver && !state.observers && !state.outputEnabled);
            }
        } finally { await probe.close(); }
    }
}
