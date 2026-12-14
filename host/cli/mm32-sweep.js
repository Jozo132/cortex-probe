import { CortexProbe } from '../src/index.js';
import { SwdMemory } from '../src/swd.js';
import { execFileSync } from 'node:child_process';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';

const serial=process.argv[2];
const root=resolve(import.meta.dirname,'../..');
const {instance:{exports:e}}=await WebAssembly.instantiate(
    readFileSync(resolve(root,'tools/cortex-emu/wasm/dist/cortex_emu.wasm')),
    {env:{cortex_emu_custom_v1:()=>0}});
e.initialize();
const pc=0x20000100, sp=0x20000800, result=0x20000600, debug=0xe000edf0;
function build(name) {
    const dir=mkdtempSync(resolve(tmpdir(),'mm32-'));
    try {
        execFileSync('arm-none-eabi-gcc',['-mcpu=cortex-m0','-mthumb','-Os','-ffreestanding','-nostdlib',
            '-D'+name,...(Object.hasOwn(lines,name)?['-DLINES']:[]),'-Wl,-Ttext=0x20000100,-e,main','-o',dir+'/test',resolve(root,'host/tests/mm32-sweep.c'),'-lgcc']);
        execFileSync('arm-none-eabi-objcopy',['-O','binary',dir+'/test',dir+'/image']);
        const bytes=readFileSync(dir+'/image');
        assert.ok(bytes.length<=result-pc);
        const image=Buffer.alloc((bytes.length+3)&~3);
        bytes.copy(image);
        return image;
    } finally { rmSync(dir,{recursive:true}); }
}
function replay(image) {
    const h=e.cortex_emu_create();
    try {
        e.cortex_emu_configure(h,0,0x08000000,16384,0x20000000,2048,8000000);
        assert.equal(e.cortex_emu_set_mm32f0010(h,1),1);
        e.cortex_emu_load_flash(h,0,sp);
        e.cortex_emu_load_flash(h,4,pc+1);
        e.cortex_emu_reset(h);
        image.forEach((v,i)=>e.cortex_emu_write8(h,pc+i,v));
        e.cortex_emu_run(h,60000000);
        return Array.from({length:32},(_,i)=>e.cortex_emu_read32(h,result+i*4)>>>0);
    } finally { e.cortex_emu_destroy(h); }
}
const lines={UART:[1,5],SPI:[8,9],ADDRESS:[6,5],PWM:[11],RAIL:[]};
async function observe(m,name) {
    const probe=m.probe;
    await m.close();
    try {
        await probe.safety.observe();
        const signals=lines[name].map(pin=>({name:'GP'+pin,pin}));
        const w=await probe.ioSession.capture({version:1,hz:1000000,count:4096,signals,
            trigger:{signal:signals[0].name,edge:'falling'}});
        assert.equal(w.state,'done');
        assert.equal(w.sampleHz,1000000);
        const edges=lines[name].map(pin=>w.edges.filter(e=>e.changed&(1<<pin)).map(e=>e.index));
        console.log(name,edges.map(a=>a.slice(0,20)));
        if(name==='UART') {
            for(const a of edges) {
                const intervals=a.slice(1).map((v,i)=>v-a[i]);
                assert.ok(intervals.some((_,i)=>i+8<=intervals.length &&
                    intervals.slice(i,i+8).every(v=>v>=48 && v<=52)),'Missing alternating UART data');
            }
        } else if(name==='PWM') {
            const a=edges[0];
            assert.ok(a.length>=20);
            const periods=[],high=[];
            for(let i=0;i+2<a.length;i+=2){
                periods.push(a[i+2]-a[i]);
                high.push(a[i+1]-a[i]);
            }
            console.log('period us',Math.min(...periods),Math.max(...periods),'high us',Math.min(...high),Math.max(...high));
            assert.ok(periods.every(v=>v>=195 && v<=205) && high.every(v=>v>=47 && v<=53));
        } else {
            const rising=w.edges.filter(e=>e.changed&(1<<signals[0].pin) && e.levels&(1<<signals[0].pin));
            assert.ok(rising.length>=8);
            const bits=rising.slice(0,8).map(e=>(e.levels>>>signals[1].pin)&1).join('');
            assert.equal(bits,name==='SPI'?'01010101':'10100010');
            if(name==='ADDRESS') assert.ok(rising[8]?.levels & (1<<signals[1].pin),'Expected NACK');
            console.log(name,bits);
        }
    } finally {
        try { await probe.safety.release(); }
        finally {
            const deadline=performance.now()+8000;
            for(;;) {
                try { await m.open({clockHz:250000}); break; }
                catch(error) {
                    if(performance.now()>deadline) throw error;
                    await new Promise(resolve=>setTimeout(resolve,200));
                }
            }
        }
    }
}
async function physical(m,image,resetFlag=0,line) {
    async function wait(mask) {
        const deadline=performance.now()+8000;
        while(performance.now()<deadline) if(await m.read32(debug)&mask) return;
        throw Error('Debug timeout');
    }
    await m.write32(debug,0xa05f0003);
    try {
        await wait(0x20000);
        await m.write32(debug+12,1);
        await m.write32(0xe000ed0c,0x05fa0004);
        await wait(0x20000);
        await m.write32Block(pc,image);
        await m.write32Block(result,Buffer.alloc(128));
        for(const [reg,value] of [[13,sp],[15,pc],[16,0x01000000],[20,1]]) {
            await m.write32(debug+8,value);
            await m.write32(debug+4,0x10000|reg);
            await wait(0x10000);
        }
        if(line) await m.write32(debug+12,0);
        await m.write32(debug,0xa05f0001);
        if(line && lines[line].length) await observe(m,line);
        await wait(0x20000);
        if(resetFlag) {
            const flags=await m.read32(0x40021024);
            assert.equal(flags & 0x60000000,resetFlag,'Wrong watchdog reset source');
            return;
        }
        const b=await m.readMemory(result,128);
        return Array.from({length:32},(_,i)=>b.readUInt32LE(i*4));
    } finally {
        await m.write32(debug+12,0);
        await m.write32(0xe000ed0c,0x05fa0004);
    }
}
const reference=JSON.parse(readFileSync(resolve(root,"host/tests/mm32-silicon.json"),"utf8"));
const p=serial && await CortexProbe.connect({serial});
const m=p && new SwdMemory(p);
try {
    if(m) {
        if(process.argv[3]==='--isolated-lines') {
            assert.deepEqual(await p.system.getPinoutRoutes(),{swdio:16,swclk:17,outputs:0});
            for(let i=0;i<16;i++){
                const state=await p.gpio.status(i);
                assert.ok(!state.driver && !state.observers && !state.outputEnabled);
            }
            await p.system.setPinout({name:'mm32-tssop20',pads:[1,2,3,5,6,8,10,11,12,13,14,15,16,17,19,20]});
        }
        await m.open({clockHz:250000});
        assert.equal(await m.read32(0xe000ed00),0x410cc200);
        assert.equal(await m.read32(0x40013400),0x8c4350d1);
    }
    if(m && process.argv[3]==='--isolated-lines') for(const name of Object.keys(lines)) {
        const words=await physical(m,build(name),0,name);
        assert.equal(words[31],0x1234cafe);
        if(name==='RAIL'){
            console.log('ADC endpoints',words.slice(0,16).map(v=>v&4095));
            for(let i=0;i<16;i++){
                assert.equal(words[i]&0x2f0000,0x200000|((i>>1)<<16));
                assert.ok(i%2 ? (words[i]&4095)>4000 : (words[i]&4095)<96);
            }
        }
    }
    if(m) for(const [name,flag] of [['WWDG',0x40000000],['IWDG',0x20000000]]) {
        try {
            await physical(m,build(name),flag);
            console.log(name,'silicon reset source pass');
        } catch(error) { console.error(name,error.message); process.exitCode=1; }
    }
    for(const name of Object.keys(reference)) {
        try {
            const image=build(name);
            const model=replay(image);
            const actual=m && await physical(m,image);
            const expected=Array(32).fill(0);
            reference[name].split(' ').forEach((word,i)=>expected[i]=parseInt(word,16));
            expected[31]=0x1234cafe;
            if(actual) actual.forEach((v,i)=>{
                if(v!==model[i]) console.log('difference',i,v.toString(16),model[i].toString(16));
            });
            assert.deepEqual(model,expected);
            if(actual) assert.deepEqual(actual,model);
            console.log(name,actual?'silicon and replay pass':'replay pass');
        } catch(error) { console.error(name,error.message.slice(0,120)); process.exitCode=1; }
    }
} finally { try { await m?.close(); } finally { await p?.close(); } }
