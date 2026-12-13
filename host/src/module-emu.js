import { connectSignals } from "./module-signals.js";
import { routePlanBindings } from "./io-routing.js";
import { encodeModule, planModuleIO } from "./modules.js";
import { Buffer } from "buffer";
import { parseMacroV3 } from "./macro-v3.js";


// Execute the original M33 package. Service traps are synthetic Thumb return
// addresses. No host firmware addresses are imported into the image.
export async function replayModule({wasm, native, image, periodUs, parameters = {}, trace, exchange, signals, plan, routing, instructionLimit = 100000}) {
    const bytes = Buffer.from(image);
    const schema = parseMacroV3(bytes);
    const header = bytes.readUInt32LE(60);
    if (schema.abi !== 4 || bytes.length !== header + schema.codeBytes + schema.initialBytes ||
        !Number.isSafeInteger(instructionLimit) || instructionLimit < 1) throw Error("Invalid Module replay");
    if (signals && (exchange || trace.some(s=>s.inputs!==undefined || s.gpioInputs!==undefined)))
        throw Error("Ambiguous signal ownership");
    const nets = signals && connectSignals(schema,signals,periodUs);
    const pins = Object.fromEntries(schema.endpoints.map((name, i) => [name, i]));
    const encode = values => encodeModule(schema, {bindings:pins, parameters:values, periodUs});
    encode(parameters);
    if (routing && plan) throw Error("Provide either routing or a plan");
    let activePlan = routing ? planModuleIO(schema,routing) : plan;
    let routeRevision = 0;
    function mapping(candidate) {
        const bindings = routePlanBindings(schema,candidate);
        const gpios = schema.endpoints.map(name=>bindings[name]);
        if (gpios.some(pin=>!Number.isInteger(pin)||pin<0||pin>31) || new Set(gpios).size!==gpios.length)
            throw Error("Invalid replay route");
        return gpios;
    }
    let gpios = activePlan && mapping(activePlan);
    const physical = levels => gpios.reduce((out,gpio,i)=>out | (((levels>>>i)&1)<<gpio),0)>>>0;
    if (native && wasm) throw Error("Select one emulator backend");
    let e = native;
    if (!e) {
        const mod = wasm instanceof WebAssembly.Module ? wasm : await WebAssembly.compile(wasm);
        e = (await WebAssembly.instantiate(mod, {env:{cortex_emu_custom_v1:() => 0}})).exports;
    }
    const h = e.cortex_emu_create();
    if (!h) throw Error("Emulator allocation failed");
    try {
        const base = schema.loadAddress, flash = 0x10000000;
        const ctx = base + 98304, services = ctx + 128, params = ctx + 256, results = ctx + 288;
        const sp = base + 131072, done = flash + 256;
        if (e.cortex_emu_configure_memory(h, 4, flash, 4096, base, 131072, 150000000))
            throw Error("Cannot configure M33 memory");
        e.cortex_emu_load_flash(h, 0, sp);
        e.cortex_emu_load_flash(h, 4, base + 1);
        e.cortex_emu_reset(h);
        e.cortex_emu_configure_unimplemented_stop(h, 1);
        const write = (address, value) => e.cortex_emu_write32(h, address, value);
        const read = address => e.cortex_emu_read32(h, address) >>> 0;
        const reg = i => e.cortex_emu_get_reg(h, i) >>> 0;
        const set = (i,v) => e.cortex_emu_set_reg(h,i,v);
        const wide = (offset, x) => {
            write(ctx + offset, Number(x & 0xffffffffn));
            write(ctx + offset + 4, Number(x >> 32n));
        };
        for (let i = 0; i < bytes.length - header; ++i)
            e.cortex_emu_write8(h, base + i + (i >= schema.codeBytes ? 81920 - schema.codeBytes : 0), bytes[header+i]);
        [services,128,1].forEach((value,i) => write(ctx + 4*i,value));
        write(ctx+40,periodUs);
        write(ctx+48,params);
        write(ctx+52,results);
        write(ctx+108,schema.endpoints.length);
        write(ctx+112,schema.endpointDirections.reduce((mask,direction,index)=>mask | (direction==="input" ? 1<<index : 0),0));
        write(ctx+116,schema.endpointDirections.reduce((mask,direction,index)=>mask | (direction==="output" ? 1<<index : 0),0));
        [4,56,768 | (schema.stream ? 128 : 0) | (schema.tunnel ? 7 : 3) | (schema.edges ? 8 : 0) |
            schema.devices.reduce((mask,d)=>mask | (d.kind==="uart"?16:d.kind==="pwm"?32:64),0)].forEach((value,i) => write(services + 4*i,value));
        const calls = schema.stream ? 11 : 6;
        for (let i=0; i<calls; ++i) write(services+12+4*i,done+3+2*i);
        schema.results.forEach((f,i) => write(results+4*i,f.min));
        const device = i => ctx + 2048 + 168*i;
        write(ctx+88,device(0));
        write(ctx+92,schema.devices.length);
        const kinds = ["","uart","pwm","spi","spiPeripheral"];
        schema.devices.forEach((d,i)=>{
            write(device(i)+8,kinds.indexOf(d.kind));
            write(device(i)+12,d.kind==="spiPeripheral"?0:d.rate);
            write(device(i)+20,d.kind==="pwm"?0:64);
        });
        const frames = [], events = [], rx = [], tx = [];
        let revision = 0, previous = 0, tick = 0, timeUs = 0n, connected = false;
        // Replay the six-cycle PIO loop in integer 6 MHz clock units.
        // Each submission is copied, like a completed DMA read. A second
        // buffer becomes available when the last words fit the FIFO.
        const wave = ctx+12288, transitions = [], queue = [];
        const pairPins = schema.endpointDirections.flatMap((dir,i)=>dir==="output"?[i]:[]);
        let nextCycle = 0n, pairOutput = 0, reserved = false, cancelled = false;
        function advanceWave() {
            while (queue.length && nextCycle <= timeUs*6n) {
                const word = queue.shift();
                pairOutput = ((word&1)<<pairPins[0]) | (((word>>1)&1)<<pairPins[1]);
                transitions.push({cycle:nextCycle,outputs:pairOutput,
                    ...(gpios ? {gpioOutputs:physical(pairOutput),routeRevision} : {})});
                nextCycle += 6n + BigInt(word>>>2);
            }
        }
        let edgeQueue = [], cursor = 0;
        function drainEdges() {
            const count = Math.min(edgeQueue.length-cursor,schema.stream ? 512 : 64);
            write(ctx+80,ctx+512);
            write(ctx+84,count);
            for (let i=0;i<count;i++) {
                const edge = edgeQueue[cursor++];
                const port = edge.gpio === undefined ? edge.port : gpios?.indexOf(edge.gpio);
                if (!Number.isInteger(port) || schema.endpointDirections[port] !== "input" ||
                    ![0,1].includes(edge.level)) throw Error("Invalid edge");
                const ticks = edge.ticks === undefined ? BigInt(edge.offsetUs)*4n : BigInt(edge.ticks);
                if (ticks<0n) throw Error("Invalid edge timestamp");
                wide(512+i*16,(ticks+2n)/4n);
                if (schema.stream) write(ctx+8704+i*4,Number(BigInt.asUintN(32,ticks)));
                write(ctx+520+i*16,port);
                write(ctx+524+i*16,edge.level);
            }
        }
        function call(phase) {
            set(0,ctx);
            set(1,phase);
            set(14,done+1);
            set(15,base+bytes.readUInt32LE(36));
            for (let n=0; n<instructionLimit; ++n) {
                const pc = reg(15);
                if (pc === done) {
                    if (reg(13) !== sp) throw Error("Unbalanced Module stack");
                    return reg(0);
                }
                if (pc > done && pc <= done+2*calls) {
                    let result;
                    switch ((pc-done)/2) {
                        case 1:
                            events.push({tick,timeUs,revision,type:reg(0),value:reg(1)});
                            result = 1; break;
                        case 2: result = rx.shift() ?? -1; break;
                        case 3: result = Number(connected && tx.length < 512); if (result) tx.push(reg(0)&255); break;
                        case 4: result = rx[0] ?? -1; break;
                        case 5: result = rx.length; break;
                        case 6: result = connected ? 512-tx.length : 0; break;
                        case 7:
                            reserved = !cancelled && queue.length<=4;
                            result = reserved ? wave : 0;
                            break;
                        case 8: {
                            const count = reg(0);
                            result = Number(reserved && !cancelled && count>0 && count<=4096);
                            if (result) {
                                reserved = false;
                                if (!queue.length && nextCycle<timeUs*6n) nextCycle=timeUs*6n;
                                for (let i=0;i<count;++i) queue.push(read(wave+4*i));
                                advanceWave();
                            }
                            break;
                        }
                        case 9: result = cancelled ? 0 : queue.length; break;
                        case 10:
                            cancelled = true;
                            queue.length = 0;
                            queue.push(reg(0)&3);
                            advanceWave();
                            result = 0;
                            break;
                        case 11:
                            drainEdges();
                            result = 1;
                            break;
                    }
                    set(0,result);
                    set(15,reg(14)-1);
                } else if (pc < base || pc >= base+schema.codeBytes || !e.cortex_emu_step(h)) {
                    throw Error("Module execution stopped at 0x"+pc.toString(16));
                }
            }
            throw Error("Module instruction limit exceeded");
        }
        let values = {...parameters};
        const outputMask = schema.endpointDirections.reduce((mask,dir,i) => dir === "output" ? mask | (1<<i) : mask,0);
        for (const sample of trace) {
            timeUs = BigInt(tick)*BigInt(periodUs);
            if (schema.stream) {
                wide(96,timeUs);
                write(ctx+104,ctx+8704);
                advanceWave();
            }
            const change = sample.rebind;
            let migrated = false;
            if (change) {
                if (!gpios || !tick || (schema.devices.length && schema.edges))
                    throw Error("Unsupported replay migration");
                if (change.revision !== routeRevision) throw Error("Stale replay routing revision");
                const candidate = change.routing ? planModuleIO(schema,change.routing) : change.plan;
                const pins = mapping(candidate);
                if (pins.some((pin,i)=>pin!==gpios[i])) {
                    if (schema.devices.some((device,index)=>device.kind!=="pwm" &&
                        sample.devices?.[index]?.idle!==true)) throw Error("Serial migration needs an idle peer");
                    if (schema.stream && (reserved || cancelled || pairOutput || queue.length ||
                        nextCycle>timeUs*6n || cursor<edgeQueue.length)) throw Error("Stream is busy");
                    gpios = pins;
                    migrated = true;
                    routeRevision++;
                }
                activePlan = candidate;
            }
            let inputs;
            if (sample.gpioInputs !== undefined) {
                const mask = sample.gpioInputs;
                if (!gpios || exchange || sample.inputs!==undefined || !Number.isInteger(mask) ||
                    mask<0 || mask>0xffffffff) throw Error("Invalid or ambiguous GPIO trace");
                inputs = gpios.reduce((out,pin,i)=>out | (((mask>>>pin)&1)<<i),0) & ~outputMask;
            } else if (nets) inputs = nets.sample(tick,timeUs,frames.at(-1)?.outputs);
            else inputs = exchange ? exchange(frames.at(-1),sample,tick) : sample.inputs ?? 0;
            if (migrated && schema.stream && inputs!==previous) throw Error("Stream baseline changed");
            if (!Number.isInteger(inputs) || inputs < 0 || inputs >= 2**schema.endpoints.length || (inputs & outputMask))
                throw Error("Invalid logical inputs");
            wide(16, BigInt(tick)); wide(24,timeUs); wide(32,timeUs);
            if (sample.patch) {
                values = {...values,...sample.patch};
                write(ctx+44,++revision);
                events.push({tick,timeUs,revision,type:0,value:revision});
            }
            const data = encode(values);
            schema.parameters.forEach((f,i) => write(params+4*i,data.readUInt32LE(12+schema.endpoints.length+4*i)));
            if (schema.edges) {
                edgeQueue = edgeQueue.slice(cursor);
                if (migrated && !schema.stream) {
                    for (const [port,direction] of schema.endpointDirections.entries())
                        if (direction === "input") edgeQueue.push({port,level:(inputs>>>port)&1,offsetUs:0});
                }
                edgeQueue = edgeQueue.concat(sample.edges ?? []);
                cursor = 0;
                const counts = new Map();
                for (const edge of edgeQueue) {
                    const port = edge.gpio===undefined ? edge.port : gpios?.indexOf(edge.gpio);
                    counts.set(port,(counts.get(port)??0)+1);
                    if (schema.stream ? counts.get(port)>=1024 : edgeQueue.length>64)
                        throw Error("Edge queue overflow");
                }
                drainEdges();
            }
            write(ctx+120,routeRevision);
            write(ctx+124,migrated ? 3 : 0);
            write(ctx+56,inputs);
            write(ctx+64,migrated ? 0 : inputs ^ previous);
            write(ctx+68,sample.message ?? 0);
            write(ctx+72,Number(sample.message !== undefined));
            connected = !!schema.tunnel && (sample.connected ?? true);
            write(ctx+76,Number(connected));
            if (!connected) rx.length = 0;
            if (sample.rx) {
                if (!connected || rx.length + sample.rx.length > 512) throw Error("Invalid serial input");
                rx.push(...sample.rx);
            }
            schema.devices.forEach((d,i)=>{
                const input = sample.devices?.[i] ?? {};
                const rx = input.rx ?? [];
                const b = device(i);
                if (rx.length>32 || rx.some(v=>!Number.isInteger(v) || v<0 || v>=2**d.bits))
                    throw Error("Invalid device RX batch");
                if (rx.length) wide(b-ctx,timeUs);
                write(b+16,read(b+16) | (input.errors ?? 0));
                write(b+24,rx.length);
                write(b+28,0);
                rx.forEach((v,j)=>e.cortex_emu_write16(h,b+36+2*j,v));
            });
            if (!tick && (call(0) || call(1))) throw Error("Module initialization failed");
            const status = call(2);
            if (schema.stream && read(ctx+60)) throw Error("Stream owns output pins");
            const outputs = schema.stream ? pairOutput : read(ctx+60);
            if (status > 1 || (outputs & ~outputMask)) throw Error("Module step failed");
            const snapshot = Object.fromEntries(schema.results.map((field,i) => {
                const v = read(results+4*i);
                return [field.name,field.type === "i32" ? v|0 : v];
            }));
            const devices = schema.devices.map((d,i)=>{
                const b = device(i), count = read(b+28), duty = read(b+32);
                if (count>32 || duty>10000 || (d.kind==="pwm" && count)) throw Error("Invalid device output");
                const tx = Array.from({length:count},(_,j)=>e.cortex_emu_read16(h,b+100+2*j));
                if (tx.some(v=>v>=2**d.bits)) throw Error("Device word out of range");
                return {tx,duty};
            });
            frames.push({tick,timeUs,revision,devices,inputs,outputs,results:snapshot,tx:tx.splice(0),
                ...(gpios ? {gpioOutputs:physical(outputs),routeRevision,fixture:activePlan.fixture} : {}),
                ...(schema.stream ? {transitions:transitions.splice(0)} : {})});
            nets?.publish(tick,timeUs,outputs);
            previous = inputs;
            if (status) break;
            ++tick;
        }
        if (frames.length) for (const phase of [3,4,5]) call(phase);
        return {frames,events};
    } finally { e.cortex_emu_destroy(h); }
}

class ReplayModuleRun {
    constructor(result, trace) {
        this.frames = result.frames;
        this.events = result.events.slice();
        this.patches = trace.flatMap((sample,tick) => sample.patch ? [{tick}] : []);
    }
    on() { return this; }
    async sequence(steps) {
        if (steps.length !== this.patches.length) throw Error("Replay patch schedule mismatch");
        return steps.map((step,index) => {
            const frame = this.frames.find(item => item.tick === step.tick);
            if (step.tick !== this.patches[index].tick || !frame || frame.revision !== index + 1)
                throw Error("Replay patch was not applied at its requested tick");
            return {revision:frame.revision,tick:BigInt(frame.tick),timeUs:frame.timeUs};
        });
    }
    async status() { return {state:"done",overruns:0}; }
    async drain() { return {dropped:0,events:this.events.splice(0,31)}; }
    async metrics() {
        const last = this.frames.at(-1);
        return {tick:BigInt(this.frames.length),timeUs:last?.timeUs ?? 0n,
            revision:last?.revision ?? 0,dropped:0,queued:0};
    }
    async snapshot() { return this.frames.at(-1)?.results ?? {}; }
    async stopAndVerifyRelease() { return {state:"done",releaseFailed:false,overruns:0}; }
}

export function createReplayModel({wasm,native,image,exchange,signals,instructionLimit}) {
    return {
        executionContract:Object.freeze({kind:native?"cortex-emu-native":"cortex-emu-replay",direction:"logical-endpoints",
            ownership:"emulator-instance",timing:"emulated-instructions",sampledTrace:true}),
        async start({periodUs,parameters,trace,plan,routing}) {
            if (!Array.isArray(trace)) throw Error("Replay model requires a sample trace");
            const result = await replayModule({wasm,native,image,periodUs,parameters,trace,plan,routing,exchange,signals,instructionLimit});
            return new ReplayModuleRun(result,trace);
        }
    };
}
