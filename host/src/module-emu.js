import { encodeModule } from "./modules.js";
import { Buffer } from "buffer";
import { parseMacroV3 } from "./macro-v3.js";


// Execute the original M33 package. Service traps are synthetic Thumb return
// addresses. No host firmware addresses are imported into the image.
export async function replayModule({wasm, image, periodUs, parameters = {}, trace, exchange, instructionLimit = 100000}) {
    const bytes = Buffer.from(image);
    const schema = parseMacroV3(bytes);
    const header = bytes.readUInt32LE(60);
    if (schema.abi !== 4 || bytes.length !== header + schema.codeBytes + schema.initialBytes ||
        !Number.isSafeInteger(instructionLimit) || instructionLimit < 1) throw Error("Invalid Module replay");
    const pins = Object.fromEntries(schema.endpoints.map((name, i) => [name, i]));
    const encode = values => encodeModule(schema, {bindings:pins, parameters:values, periodUs});
    encode(parameters);
    const mod = wasm instanceof WebAssembly.Module ? wasm : await WebAssembly.compile(wasm);
    const {exports:e} = await WebAssembly.instantiate(mod, {env:{cortex_emu_custom_v1:() => 0}});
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
        [services,96,1].forEach((value,i) => write(ctx + 4*i,value));
        write(ctx+40,periodUs);
        write(ctx+48,params);
        write(ctx+52,results);
        [4,36,(schema.tunnel ? 7 : 3) | (schema.edges ? 8 : 0) |
            schema.devices.reduce((mask,d)=>mask | (d.kind==="uart"?16:d.kind==="pwm"?32:64),0)].forEach((value,i) => write(services + 4*i,value));
        for (let i=0; i<6; ++i) write(services+12+4*i,done+3+2*i);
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
                if (pc > done && pc <= done+12) {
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
            const inputs = exchange ? exchange(frames.at(-1), sample, tick) : sample.inputs ?? 0;
            if (!Number.isInteger(inputs) || inputs < 0 || inputs >= 2**schema.endpoints.length || (inputs & outputMask))
                throw Error("Invalid logical inputs");
            timeUs = BigInt(tick)*BigInt(periodUs);
            wide(16, BigInt(tick)); wide(24,timeUs); wide(32,timeUs);
            if (sample.patch) {
                values = {...values,...sample.patch};
                write(ctx+44,++revision);
                events.push({tick,timeUs,revision,type:0,value:revision});
            }
            const data = encode(values);
            schema.parameters.forEach((f,i) => write(params+4*i,data.readUInt32LE(12+schema.endpoints.length+4*i)));
            if (schema.edges) {
                const edges = sample.edges ?? [];
                if (edges.length > 64) throw Error("Edge queue overflow");
                write(ctx+80,ctx+512);
                write(ctx+84,edges.length);
                edges.forEach(({offsetUs,port,level},i) => {
                    if (schema.endpointDirections[port] !== "input" || ![0,1].includes(level))
                        throw Error("Invalid edge");
                    wide(512+i*16,BigInt(offsetUs));
                    write(ctx+520+i*16,port);
                    write(ctx+524+i*16,level);
                });
            }
            write(ctx+56,inputs);
            write(ctx+64,inputs ^ previous);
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
            const status = call(2), outputs = read(ctx+60);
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
            frames.push({tick,timeUs,revision,devices,inputs,outputs,results:snapshot,tx:tx.splice(0)});
            previous = inputs;
            if (status) break;
            ++tick;
        }
        if (frames.length) for (const phase of [3,4,5]) call(phase);
        return {frames,events};
    } finally { e.cortex_emu_destroy(h); }
}
