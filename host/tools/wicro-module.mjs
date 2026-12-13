import { readFile, writeFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve,dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";

// Optional external Wicro checkout with its verified LLVM WASM cache.
const [wicro, manifest, output, base] = process.argv.slice(2);
if (!base || !Number.isSafeInteger(Number(base))) throw Error("Expected WICRO MANIFEST OUTPUT ADDRESS");
const { NodeWasiRunner } = await import(pathToFileURL(resolve(wicro,"packages/runtime/src/index.js")));
const runner = new NodeWasiRunner();
const root = resolve(import.meta.dirname,"../..");
const cache = resolve(wicro,"toolchain/llvm-wasm/cache");
const schema = JSON.parse(await readFile(manifest,"utf8"));
if (schema.abi !== 4 || !schema.sources?.length || schema.libraries?.length)
    throw Error("Wicro requires ABI 4 sources without external libraries");
const dir = await mkdtemp(resolve(tmpdir(),"module-"));
try {
    async function invoke(args) {
        const result = await runner.run(resolve(cache,"llvm.wasm"),{args,preopens:{
            "/tmp":dir,"/sdk":resolve(root,"modules/include"),"/src":resolve(dirname(manifest)),
            "/resource":resolve(cache,"clang-resource/include")}});
        if (result.exitCode) throw Error(result.stderr || result.stdout || "Wicro failed");
    }
    const objects = [];
    for (const source of schema.sources) {
        const object = "/tmp/"+objects.length+".o";
        await invoke(["clang","--target=arm-none-eabi","-mcpu=cortex-m33","-mthumb","-mfloat-abi=soft",
            "-ffreestanding","-nostdlib","-isystem","/resource","-I/sdk","-Os","-ffunction-sections",
            "-fno-exceptions","-fno-rtti","-c","/src/"+source,"-o",object]);
        objects.push(object);
    }
    const script = await readFile(resolve(root,"firmware/macro/module-v3.ld"),"utf8");
    await writeFile(resolve(dir,"module.ld"),script.replaceAll("macro_main","module_main"));
    await invoke(["ld.lld","--gc-sections","--defsym=MACRO_BASE="+Number(base),"-T","/tmp/module.ld",
        ...objects,"-o","/tmp/module.elf"]);
    execFileSync(process.execPath,[resolve(import.meta.dirname,"pack-macro-v3.mjs"),
        resolve(dir,"module.elf"),output,base,manifest],{stdio:"inherit"});
} finally { await rm(dir,{recursive:true,force:true}); }
