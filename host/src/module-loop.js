import { replayModule } from "./module-emu.js";
import { loadFirmware } from "./firmware-regression.js";
import { parseMacroV3 } from "./macro-v3.js";

// Resolve a directed GPIO net at each sample. A target sees the previous
// publication, then advances to the next sample before the Module runs.
export async function closedLoop({wasm, elf, profile, bindings, beforeSample, ...options}) {
    const schema = parseMacroV3(options.image);
    const used = new Set();
    const routes = schema.endpoints.map((name,i) => {
        const {port,pin} = bindings[name] ?? {};
        if (!Number.isInteger(port) || port < 0 || port > 6 || !Number.isInteger(pin) || pin < 0 || pin > 15 ||
            used.has(port*16+pin)) throw Error("Invalid target binding for "+name);
        used.add(port*16+pin);
        return {port,mask:1<<pin,logical:1<<i,drive:schema.endpointDirections[i] === "output"};
    });
    const module = wasm instanceof WebAssembly.Module ? wasm : await WebAssembly.compile(wasm);
    const {exports:emu} = await WebAssembly.instantiate(module,{env:{cortex_emu_custom_v1:()=>0}});
    emu.initialize();
    const handle = emu.cortex_emu_create();
    if (!handle) throw Error("Cannot allocate target");
    try {
        const failure = loadFirmware(emu,handle,elf,profile);
        if (failure) throw Error(failure.reason ?? failure.verdict);
        const cyclesPerTick = options.periodUs * profile.memory.clockHz / 1e6;
        if (!Number.isSafeInteger(cyclesPerTick) || cyclesPerTick < 1 || cyclesPerTick > 10000000)
            throw Error("Unsupported target cycle interval");
        let cycles = 0;
        const exchange = (previous,sample,tick) => {
            const drive = new Map();
            for (const r of routes) if (r.drive) {
                const value = drive.get(r.port) ?? emu.cortex_emu_get_gpio_input(handle,r.port);
                drive.set(r.port, previous?.outputs & r.logical ? value | r.mask : value & ~r.mask);
            }
            for (const [port,value] of drive) emu.cortex_emu_set_gpio_input(handle,port,value);
            beforeSample?.({emu,handle,tick,sample});
            const deadline = (tick+1)*cyclesPerTick;
            while (cycles < deadline) {
                const ran = emu.cortex_emu_run(handle,deadline-cycles);
                if (!ran) throw Error("Virtual target halted at tick "+tick);
                cycles += ran;
            }
            let inputs = 0;
            for (const r of routes) if (!r.drive && (emu.cortex_emu_get_gpio_output(handle,r.port) & r.mask))
                inputs |= r.logical;
            return inputs;
        };
        const result = await replayModule({...options,wasm:module,exchange});
        return {...result,cycles};
    } finally { emu.cortex_emu_destroy(handle); }
}
