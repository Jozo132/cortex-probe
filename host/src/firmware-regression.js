import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

export function loadFirmware(emu, handle, elf, profile) {
    const { core, flashBase, flashSize, sramBase, sramSize, clockHz } = profile.memory;
    if (emu.cortex_emu_configure_memory(handle, core, flashBase, flashSize, sramBase, sramSize, clockHz) !== 0) {
        return { verdict: "unsupported", reason: "ELF staging memory setup failed" };
    }
    const pointer = emu.cortex_emu_image_scratch(elf.length);
    if (!pointer) return { verdict: "invalid-elf", reason: "ELF exceeds emulator staging space" };
    new Uint8Array(emu.memory.buffer, pointer, elf.length).set(elf);
    if (emu.cortex_emu_load_elf_flash(handle, pointer, elf.length) !== 0) return { verdict: "invalid-elf" };
    const flash = new Uint32Array(flashSize / 4);
    for (let index = 0; index < flash.length; ++index) {
        flash[index] = emu.cortex_emu_read32(handle, flashBase + index * 4);
    }
    if (!profile.configure(emu, handle)) return { verdict: "unsupported", reason: "Device profile setup failed" };
    for (let index = 0; index < flash.length; ++index) {
        if (flash[index] !== 0xffffffff) emu.cortex_emu_load_flash(handle, index * 4, flash[index]);
    }
    emu.cortex_emu_reset(handle);
}

async function runImage(module, elf, profile, scenario) {
    const missing = scenario.capabilities.filter(capability => !profile.capabilities.includes(capability));
    if (missing.length) return { verdict: "unsupported", missing };
    const { exports: emu } = await WebAssembly.instantiate(module, { env: { cortex_emu_custom_v1: () => 0 } });
    emu.initialize();
    const handle = emu.cortex_emu_create();
    if (!handle) throw new Error("Could not create emulator");
    try {
        const failure = loadFirmware(emu, handle, elf, profile);
        if (failure) return failure;
        profile.applyStimulus(emu, handle, scenario.stimulus);

        const readWord = index => emu.cortex_emu_read32(handle, profile.mailbox + index * 4) >>> 0;
        let cycles = 0;
        while (cycles < scenario.cycleLimit && readWord(0) !== scenario.ready) {
            const ran = emu.cortex_emu_run(handle, Math.min(256, scenario.cycleLimit - cycles));
            if (!ran) return { verdict: "halted" };
            cycles += ran;
        }
        if (readWord(0) !== scenario.ready) return { verdict: "timeout" };

        const valid = readWord(1);
        const observations = Object.fromEntries(scenario.observations.map(([name], index) =>
            [name, valid & (1 << index) ? readWord(index + 2) : null]));
        const unexpected = scenario.observations.find(([name, expected]) => observations[name] !== expected);
        const firstUnexpectedDifference = unexpected ? {
            observation: unexpected[0], expected: unexpected[1], actual: observations[unexpected[0]],
        } : null;
        const verdict = Object.values(observations).includes(null) ? "missing-observation" : unexpected ? "fail" : "pass";
        return { verdict, observations, firstUnexpectedDifference };
    } finally {
        emu.cortex_emu_destroy(handle);
    }
}

export async function compareFirmware({ wasm, baseline, candidate, profile, scenario }) {
    const module = await WebAssembly.compile(wasm);
    const before = await runImage(module, baseline, profile, scenario);
    const after = await runImage(module, candidate, profile, scenario);
    const repeat = await runImage(module, baseline, profile, scenario);
    const determinate = result => result.verdict === "pass" || result.verdict === "fail";
    const control = {
        verdict: determinate(before) && determinate(repeat) ?
            (isDeepStrictEqual(before, repeat) ? "pass" : "fail") : "incomplete",
        repeat,
    };
    const firstUnexpectedDifference = [
        ["candidate", after], ["baseline", before],
    ].find(([, result]) => result.firstUnexpectedDifference);
    const report = {
        schemaVersion: 1, profile: profile.id, scenario: scenario.id, wasmSha256: sha256(wasm),
        baseline: { sha256: sha256(baseline), ...before },
        candidate: { sha256: sha256(candidate), ...after },
        baselineControl: control,
        firstUnexpectedDifference: firstUnexpectedDifference ? {
            image: firstUnexpectedDifference[0], ...firstUnexpectedDifference[1].firstUnexpectedDifference,
        } : null,
    };
    const exitCode = !determinate(before) || !determinate(after) || control.verdict === "incomplete" ? 2 :
        after.verdict === "pass" && control.verdict === "pass" ? 0 : 1;
    return { report, exitCode };
}