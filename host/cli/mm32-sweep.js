import { CortexProbe } from '../src/index.js';
import { SwdMemory } from '../src/swd.js';
import { execFileSync } from 'node:child_process';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';

const serial=process.argv.slice(2).find(arg=>!arg.startsWith('--'));
const selected=process.argv.find(arg=>arg.startsWith('--case='))?.slice(7);
const isolated=process.argv.includes('--isolated-lines');
const flashCases=new Set(['FLASHHALF','FLASHCAL8','FLASHCAL24','FLASHCAL48']);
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
function loadReplay(image) {
    const h=e.cortex_emu_create();
    e.cortex_emu_configure(h,0,0x08000000,16384,0x20000000,2048,8000000);
    assert.equal(e.cortex_emu_set_mm32f0010(h,1),1);
    e.cortex_emu_load_flash(h,0,sp);
    e.cortex_emu_load_flash(h,4,pc+1);
    e.cortex_emu_reset(h);
    for(let i=0;i<128;i+=4) e.cortex_emu_write32(h,result+i,0);
    image.forEach((v,i)=>e.cortex_emu_write8(h,pc+i,v));
    return h;
}

function replay(image, name) {
    const h=loadReplay(image);
    if(flashCases.has(name))
        for(let offset=0x3c00;offset<0x4000;offset+=4) e.cortex_emu_load_flash(h,offset,0xffffffff);
    try {
        e.cortex_emu_run(h,60000000);
        if(name==="IRQLOCKUP") return lockupWords(Boolean(e.cortex_emu_is_lockup(h)));
        return Array.from({length:32},(_,i)=>e.cortex_emu_read32(h,result+i*4)>>>0);
    } finally { e.cortex_emu_destroy(h); }
}
const lines={TIMERROUTES:[],UARTROUTES:[],DEADTIME:[],BLDC:[],UART:[1,5],SPI:[8,9],ADDRESS:[6,5],PWM:[11],RAIL:[]};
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
        finally { await reopen(m); }
    }
}
async function reopen(m) {
    const deadline=performance.now()+8000;
    for(;;) {
        try { await m.open({clockHz:250000}); break; }
        catch(error) {
            if(performance.now()>deadline) throw error;
            await new Promise(resolve=>setTimeout(resolve,200));
        }
    }
}
async function captureStep(m,step,pins,count) {
    const probe=m.probe;
    await m.write32(result,step);
    const deadline=performance.now()+500;
    while(await m.read32(result+12)!==step) assert.ok(performance.now()<deadline,'Target update timeout');
    await m.close();
    let samples;
    try {
        await probe.safety.observe();
        const w=await probe.ioSession.capture({version:1,hz:2000000,count,
            signals:pins.map(pin=>({name:'GP'+pin,pin}))});
        assert.equal(w.state,'done');
        assert.equal(w.sampleHz,2000000);
        assert.equal(w.samples.length,count);
        samples=w.samples;
    } finally {
        try { await probe.safety.release(); }
        finally { await reopen(m); }
    }
    return samples;
}

// Compare complete high/low cycles so an arbitrary capture phase cannot bias duty.
function timerPulse(samples, pin, timestamps, expectedPeriod=400) {
    const edges = [];
    let previous = samples[0] >>> pin & 1;
    for (let i=1;i<samples.length;i++){
        const level=samples[i]>>>pin&1;
        if(level!==previous){ edges.push({i:timestamps?.[i] ?? i,level}); previous=level; }
    }
    const periods=[], duties=[];
    for(let i=0;i+2<edges.length;i++){
        const [rise,fall,next]=edges.slice(i,i+3);
        if(!rise.level) continue;
        const period=next.i-rise.i;
        periods.push(period);
        duties.push(Math.round(100*(fall.i-rise.i)/period));
    }
    if(periods.length<3 || periods.some(n=>Math.abs(n-expectedPeriod)>expectedPeriod*0.015)) return null;
    return duties.sort((a,b)=>a-b)[duties.length>>1];
}

const routePins=Array.from({length:16},(_,i)=>i);
const bondedPins=[11,12,3,16,17,1,0,4,5,6,7,8,9,10,15,2];
const timerRouteReference=JSON.parse(readFileSync(resolve(root,'host/tests/mm32-timer-routes.json'),'utf8'));
function recordTimerRoutes(records, step, samples, timestamps, period) {
    const routes=routePins.flatMap(pin=>{
        const duty=timerPulse(samples,pin,timestamps,period);
        return duty===null?[]:[{pin,duty}];
    });
    if(routes.length) records.push({timer:[1,3,14][Math.floor((step-1)/16)],af:(step-1)%16,routes});
}

async function timerRoutes(m) {
    const records=[];
    for(let step=1;step<=48;step++){
        recordTimerRoutes(records,step,await captureStep(m,step,routePins,2048));
    }
    await m.write32(result,49);
    assert.deepEqual(records,timerRouteReference,'Physical timer pin routes');
    console.log('Timer mux silicon pass, 48 configurations across 16 pins');
}

function uartPins(samples, timestamps, bitTime=100) {
    return routePins.filter(pin=>{
        let previous=samples[0]>>>pin&1, last, alternating=0;
        for(let i=1;i<samples.length;i++){
            const level=samples[i]>>>pin&1;
            if(level===previous) continue;
            const time=timestamps?.[i] ?? i;
            alternating=Math.abs(time-last-bitTime)<=bitTime*0.04?alternating+1:0;
            if(alternating>=8) return true;
            previous=level;
            last=time;
        }
        return false;
    });
}

const uartRouteReference=JSON.parse(readFileSync(resolve(root,'host/tests/mm32-uart-routes.json'),'utf8'));
function recordUartRoutes(records,step,samples,timestamps,bitTime) {
    const pins=uartPins(samples,timestamps,bitTime);
    if(pins.length) records.push({uart:Math.floor((step-1)/16)+1,af:(step-1)%16,pins});
}

async function uartRoutes(m) {
    const records=[];
    for(let step=1;step<=32;step++){
        recordUartRoutes(records,step,await captureStep(m,step,routePins,4096));
    }
    await m.write32(result,33);
    assert.deepEqual(records,uartRouteReference,'Physical UART TX pin routes');
    console.log('UART TX mux silicon pass, 32 configurations across 16 pins');
}

function replayRoutes(image, steps, duration, record, reference, label) {
    const h=loadReplay(image);
    try {
        const records=[];
        for(let step=1;step<=steps;step++){
            e.cortex_emu_write32(h,result,step);
            for(let block=0;e.cortex_emu_read32(h,result+12)!==step;block++){
                assert.ok(block<2000,'Emulated target update timeout at step '+step);
                e.cortex_emu_run(h,512);
            }
            const samples=[], timestamps=[];
            let time=0;
            while(time<duration){
                const levels=e.cortex_emu_get_gpio_output(h,0)|(e.cortex_emu_get_gpio_output(h,1)<<16);
                let sample=0;
                for(let pin=0;pin<16;pin++) sample|=(levels>>>bondedPins[pin]&1)<<pin;
                samples.push(sample);
                timestamps.push(time);
                time+=e.cortex_emu_run(h,4);
                assert.ok(time>timestamps.at(-1),'Emulated capture stopped');
            }
            record(records,step,samples,timestamps);
        }
        assert.deepEqual(records,reference,'Emulated '+label+' pin routes');
        console.log(label+' mux replay pass, '+steps+' configurations across 16 pins');
    } finally { e.cortex_emu_destroy(h); }
}

async function deadTime(m) {
    const widths=[];
    for(let code=0;code<256;code++){
        const samples=await captureStep(m,code+1,[9,10],1600);
        const gaps=[];
        let start=-1,previous=0;
        for(const [i,sample] of samples.entries()){
            const state=(sample>>9)&3;
            assert.notEqual(state,3,'Complementary overlap at '+code);
            if(state){
                if(previous && previous!==state) gaps.push(i-start-1);
                start=i;
                previous=state;
            }
        }
        assert.ok(gaps.length>=2,'Missing edges at '+code);
        widths.push(gaps.reduce((a,b)=>a+b)/gaps.length/2);
        if(code%32===31) console.log('DTG',code,widths.at(-1));
    }
    await m.write32(result,257);
    console.log('Dead time us',JSON.stringify(widths));
}
// Averaged two-phase conduction model. One captured duty vector drives
// one millisecond of virtual time, integrated in ten electrical substeps.
async function motor(m) {
    let angle=0, speed=0, current=0, peak=0;
    const visited=new Set(), pins=[9,11,13,10,12,14];
    for(let step=1;step<=120;step++){
        const sector=Math.floor(angle*7*3/Math.PI)%6;
        visited.add(sector);
        await m.write32(result+4,sector);
        await m.write32(result+8,Math.round(speed));
        const samples=await captureStep(m,step,pins,600);
        const duty=pins.map(pin=>samples.reduce((n,x)=>n+((x>>>pin)&1),0)/samples.length);
        for(let k=0;k<3;k++){
            const mask=(1<<pins[k])|(1<<pins[k+3]);
            assert.ok(samples.every(x=>(x&mask)!==mask),'Overlapping complementary outputs');
            const off=1-duty[k]-duty[k+3];
            assert.ok(off>0.02 && off<0.06,'Missing dead time '+JSON.stringify(duty));
        }
        const high=Math.floor(sector/2), low=Math.floor(((sector+3)%6)/2);
        const drive=duty[high]-duty[low];
        if(step===1 || step%20===0) console.log({step,sector,duty,speed,current});
        assert.ok(drive>0.04 && Math.abs(duty[3-high-low]-0.48)<0.04,'Unexpected physical commutation');
        for(let i=0;i<10;i++){
            const load=step>60?0.12:0.03;
            current+=(12*drive-0.8*current-0.04*speed)*0.0001/0.001;
            speed+=(0.04*current-load-0.0002*speed)*0.0001/0.00015;
            angle+=speed*0.0001;
            peak=Math.max(peak,current);
        }
    }
    await m.write32(result,121);
    console.log({speed,peak,angle,sectors:visited.size});
    assert.equal(visited.size,6);
}
function lockupWords(locked) {
    const words=Array(32).fill(0);
    words[0]=Number(locked);
    words[31]=0x1234cafe;
    return words;
}

async function physical(m,image,resetFlag=0,line,lockup=false) {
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
        if(line==="UARTROUTES") await uartRoutes(m);
        if(line==="TIMERROUTES") await timerRoutes(m);
        if(line==="DEADTIME") await deadTime(m);
        if(line==="BLDC") await motor(m);
        if(line && lines[line].length) await observe(m,line);
        if(lockup){
            await wait(1<<19);
            return lockupWords(true);
        }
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
async function readTargetFlash(m) {
    const pages=[];
    for(let offset=0;offset<0x4000;offset+=512) pages.push(await m.readMemory(0x08000000+offset,512));
    return Buffer.concat(pages);
}

// These fields measure elapsed SysTick cycles, including software and polling overhead.
const flashCycleTolerance=new Map([[7,6],[8,6],[11,4],[12,4],[20,0],[27,4],[28,4],[29,4],[30,4]]);
function verifyFlashCalibration(name,actual,reference,source) {
    for(let i=0;i<reference.length;i++){
        if(!flashCycleTolerance.has(i)) {
            assert.equal(actual[i],reference[i],name+' '+source+' result word '+i);
            continue;
        }
        const tolerance=i===20?Math.ceil(reference[i]/1000)+32:flashCycleTolerance.get(i);
        assert.ok(Math.abs(actual[i]-reference[i])<=tolerance,
            name+' '+source+' cycles at word '+i+' differ: '+actual[i]+' vs '+reference[i]+' ±'+tolerance);
    }
    console.log(name,source,JSON.stringify({
        programCycles:[actual[7],actual[8]],eraseCycles:actual[20],
        read32Cycles:[actual[11],actual[12]],linearFetchCycles:[actual[27],actual[28]],
        branchLoopCycles:[actual[29],actual[30]],
    }));
}

const reference=JSON.parse(readFileSync(resolve(root,"host/tests/mm32-silicon.json"),"utf8"));
if(selected) assert.ok(Object.hasOwn(reference,selected) || ['TIMERROUTES','UARTROUTES'].includes(selected) || (serial && isolated && Object.hasOwn(lines,selected)),'Unknown replay case');
const p=serial && await CortexProbe.connect({serial});
const m=p && new SwdMemory(p);
try {
    if(m) {
        if(isolated) {
            assert.deepEqual(await p.system.getPinoutRoutes(),{swdio:16,swclk:17,outputs:0});
            for(let i=0;i<16;i++){
                const state=await p.gpio.status(i);
                assert.ok(!state.driver && !state.observers && !state.outputEnabled);
            }
            await p.system.setPinout({name:'mm32-tssop20',pads:[1,2,3,5,6,8,10,11,12,13,14,15,16,17,19,20]});
        }
        await m.open({clockHz:selected==="CLOCKPWR"?10000:250000});
        assert.equal(await m.read32(0xe000ed00),0x410cc200);
        assert.equal(await m.read32(0x40013400),0x8c4350d1);
    }
    if(m && isolated) for(const name of Object.keys(lines).filter(name=>!selected || name===selected)) {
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
    if(!selected || selected==='TIMERROUTES')
        replayRoutes(build('TIMERROUTES'),48,8192,(...args)=>recordTimerRoutes(...args,1600),timerRouteReference,'Timer');
    if(!selected || selected==='UARTROUTES')
        replayRoutes(build('UARTROUTES'),32,16384,(...args)=>recordUartRoutes(...args,400),uartRouteReference,'UART TX');
    if(m && !selected) for(const [name,flag] of [['WWDG',0x40000000],['IWDG',0x20000000]]) {
        try {
            await physical(m,build(name),flag);
            console.log(name,'silicon reset source pass');
        } catch(error) { console.error(name,error.message); process.exitCode=1; }
    }
    for(const name of selected?(Object.hasOwn(reference,selected)?[selected]:[]):Object.keys(reference)) {
        try {
            const image=build(name);
            const model=replay(image,name);
            // The core can run below the regular SWD rate during the prescaler sweep.
            if(m && name==="CLOCKPWR" && !selected){
                await m.close();
                await m.open({clockHz:10000});
            }
            let previousFlash;
            if(m && flashCases.has(name)){
                if(!selected) continue; // Scratch writes require an explicit case selection.
                previousFlash=await readTargetFlash(m);
                assert.ok(previousFlash.subarray(0x3c00).every(value=>value===255),'Scratch flash page is not erased');
            }
            const actual=m && await physical(m,image,0,undefined,name==="IRQLOCKUP");
            if(previousFlash){
                assert.deepEqual(await readTargetFlash(m),previousFlash,'The scratch-page test did not preserve the complete flash image');
                console.log('Scratch page erased and all 16 KiB verified unchanged');
            }
            const expected=Array(32).fill(0);
            reference[name].split(' ').forEach((word,i)=>expected[i]=parseInt(word,16));
            expected[31]=0x1234cafe;
            if(name.startsWith("FLASHCAL")){
                verifyFlashCalibration(name,model,expected,'replay');
                if(actual) verifyFlashCalibration(name,actual,expected,'silicon');
                continue;
            }
            if(actual) actual.forEach((v,i)=>{
                if(v!==model[i]) console.log('difference',i,v.toString(16),model[i].toString(16));
            });
            assert.deepEqual(model,expected);
            if(actual) assert.deepEqual(actual,model);
            console.log(name,actual?'silicon and replay pass':'replay pass');
        } catch(error) { console.error(name,error.message.slice(0,120)); process.exitCode=1; }
    }
} finally { try { await m?.close(); } finally { await p?.close(); } }
