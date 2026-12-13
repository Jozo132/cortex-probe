import { readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { resolve, dirname } from "node:path";
import { CortexProbe } from "../src/index.js";
import { parseMacroV3 } from "../src/macro-v3.js";
import { planModule } from "../src/modules.js";
import { buildModule } from "../tools/build-module.mjs";
import { firstDivergence, experiment, sweep, discover, reportArtifacts } from "../src/hil.js";

import { compareFirmware } from "../src/firmware-regression.js";
import { stm32f103c8 } from "../src/firmware-profile.js";

const json = async path => JSON.parse(await readFile(path,"utf8"));
const print = result => console.log(JSON.stringify(result,(_,v)=>typeof v === "bigint" ? String(v) : v,2));
const sha = bytes => createHash("sha256").update(bytes).digest("hex");

export async function hilCommand(action,[file,prefix]) {
    const scenario = await json(file);
    const wasm = await readFile(new URL("../../tools/cortex-emu/wasm/dist/cortex_emu.wasm",import.meta.url));
    if (action === "compare" && scenario.firmware) {
        const {baseline,candidate,profile,experiment} = scenario.firmware;
        if (profile !== stm32f103c8.id) throw Error("Unsupported target profile");
        const comparison = await compareFirmware({wasm,profile:stm32f103c8,scenario:experiment,
            baseline:await readFile(resolve(dirname(file),baseline)),
            candidate:await readFile(resolve(dirname(file),candidate))});
        process.exitCode = comparison.exitCode;
        return print(comparison.report);
    }
    const image = await readFile(resolve(dirname(file),scenario.image));
    const backend = {wasm:await WebAssembly.compile(wasm),image};
    const run = s => experiment(backend,s);
    const identity = {imageSha256:sha(image),wasmSha256:sha(wasm)};
    if (scenario.imageSha256 && scenario.imageSha256 !== identity.imageSha256) throw Error("Module changed");
    if (scenario.wasmSha256 && scenario.wasmSha256 !== identity.wasmSha256) throw Error("Emulator changed");
    if (action === "discover") {
        const result = await discover(run,scenario,scenario.search);
        Object.assign(result.reproduction,identity);
        return print({...identity,...result});
    }
    if (action === "sweep") {
        const result = await sweep(run,scenario,scenario.axes,scenario);
        if (result.truncated || result.cases.some(c=>c.verdict !== "pass")) process.exitCode = 1;
        return print({...identity,...result});
    }
    if (!["run","replay","report","compare"].includes(action)) throw Error("Unknown HIL operation");
    const result = await run(scenario);
    if (action === "compare") {
        const candidate = await readFile(resolve(dirname(file),scenario.candidate));
        const after = await experiment({...backend,image:candidate},scenario);
        const firstDifference = firstDivergence(result,after);
        if (firstDifference >= 0 || result.verdict !== "pass" || after.verdict !== "pass") process.exitCode = 1;
        return print({...identity,candidateSha256:sha(candidate),firstDifference,before:result.checks,after:after.checks});
    }
    if (action === "report") {
        if (!prefix) throw Error("Supply output prefix");
        for (const [format,content] of Object.entries(reportArtifacts(result,scenario)))
            await writeFile(prefix+"."+format,content);
    }
    if (result.verdict !== "pass") process.exitCode = result.verdict === "fail" ? 1 : 2;
    print({...identity,...result});
}

export async function moduleCommand(action,[file,config,address],options) {
    if (action === "build" && address) return print(buildModule(file,config,address));
    if (action === "validate" || action === "plan") {
        const bytes = await readFile(file), schema = parseMacroV3(bytes);
        if (schema.abi !== 4 || bytes.length !== bytes.readUInt32LE(60)+schema.codeBytes+schema.initialBytes)
            throw Error("Expected complete ABI 4 package");
        if (action === "plan") planModule(schema,await json(config));
        return print({...schema,sha256:sha(bytes)});
    }
    const probe = await CortexProbe.connect({serial:options.serial,path:options.port});
    try {
        await probe.safety.observe(5000);
        const api = probe.modules;
        if (action === "build") return print(buildModule(file,config,(await api.capabilities()).loadAddress));
        if (["list","inspect","remove","capabilities"].includes(action)) return print(await api[action]() ?? {removed:true});
        if (action === "parameters") return print((await api.describe()).parameters);
        if (action === "install") return print((await api.install(await readFile(file))).schema);
        if (!["start","monitor"].includes(action)) throw Error("Use modules start CONFIG or modules monitor CONFIG");
        const settings = await json(file);
        const run = await api.start({...settings,renewMs:500});
        const controller = new AbortController();
        const stop = () => controller.abort();
        process.once("SIGINT",stop);
        let failure;
        const sequence = run.sequence(settings.patches ?? [], {
            timeoutMs:settings.sequenceTimeoutMs,signal:controller.signal
        }).catch(error => {
            if (error !== controller.signal.reason) failure = error;
            stop();
        });
        try {
            while (!controller.signal.aborted && (await run.status()).state === "running") {
                if (action === "monitor") print({metrics:await run.metrics(),...await run.drain()});
                await delay(50);
            }
            await sequence;
            if (failure) throw failure;
        } finally {
            process.off("SIGINT",stop);
            stop();
            const status = await run.stopAndVerifyRelease();
            await sequence;
            if (action === "monitor") {
                let batch;
                do {
                    batch = await run.drain();
                    print(batch);
                } while (batch.events.length === 31);
            }
            if (!["stopped","done"].includes(status.state)) process.exitCode = 1;
            print({status,metrics:await run.metrics(),results:await run.snapshot()});
        }
    } finally { await probe.close(); }
}
