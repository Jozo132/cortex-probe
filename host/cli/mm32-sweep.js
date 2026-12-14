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
            '-D'+name,'-Wl,-Ttext=0x20000100,-e,main','-o',dir+'/test',resolve(root,'host/tests/mm32-sweep.c'),'-lgcc']);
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
async function physical(m,image) {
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
        await m.write32(debug,0xa05f0001);
        await wait(0x20000);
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
        await m.open({clockHz:250000});
        assert.equal(await m.read32(0xe000ed00),0x410cc200);
        assert.equal(await m.read32(0x40013400),0x8c4350d1);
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
