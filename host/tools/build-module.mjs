import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, dirname } from "node:path";
import { createHash } from "node:crypto";
import { parseMacroV3 } from "../src/macro-v3.js";

export function buildModule(file, output, address) {
    const manifest = JSON.parse(readFileSync(file, "utf8"));
    if (manifest.abi !== 4 || !manifest.sources?.length) throw Error("Expected ABI 4 manifest with sources");
    const dir = mkdtempSync(resolve(tmpdir(), "module-"));
    const root = resolve(import.meta.dirname, "../..");
    const flags = ["-mcpu=cortex-m33", "-mthumb", "-mfloat-abi=soft", "-Os", "-ffreestanding",
        "-ffunction-sections", "-fdata-sections", "-fstack-usage", "-I", resolve(root, "modules/include")];
    try {
        const objects = manifest.sources.map((source, i) => {
            const cpp = /\.(cc|cpp|cxx)$/.test(source);
            const object = resolve(dir, i + ".o");
            execFileSync(cpp ? "arm-none-eabi-g++" : "arm-none-eabi-gcc", [...flags,
                ...(cpp ? ["-fno-exceptions", "-fno-rtti", "-fno-threadsafe-statics"] : []),
                "-c", resolve(dirname(file), source), "-o", object]);
            return object;
        });
        const elf = resolve(dir, "module.elf");
        const script = readFileSync(resolve(root, "firmware/macro/module-v3.ld"), "utf8").replaceAll("macro_main", "module_main");
        writeFileSync(resolve(dir, "module.ld"), script);
        execFileSync("arm-none-eabi-gcc", [...flags, "-nostdlib", "-Wl,--gc-sections,--defsym,MACRO_BASE=" + address,
            "-T", resolve(dir, "module.ld"), ...objects, ...(manifest.libraries ?? []).map(f => resolve(dirname(file), f)), "-lgcc", "-o", elf]);
        execFileSync(process.execPath, [resolve(import.meta.dirname, "pack-macro-v3.mjs"), elf, resolve(dir, "image"), String(address), file]);
        const bytes = readFileSync(resolve(dir, "image"));
        const report = { ...parseMacroV3(bytes), sha256: createHash("sha256").update(bytes).digest("hex"),
            frames: objects.flatMap(o => readFileSync(o.replace(/\.o$/, ".su"), "utf8").trim().split("\n")
                .filter(Boolean).map(line => line.split("\t").slice(1))) };
        if (report.frames.some(([size]) => Number(size) > manifest.stackBytes)) throw Error("Frame exceeds declared stack");
        writeFileSync(output, bytes);
        return report;
    } finally { rmSync(dir, { recursive: true, force: true }); }
}
if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(buildModule(...process.argv.slice(2)), null, 2));
