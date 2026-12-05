import { readFile } from "node:fs/promises";
import { adc1Publication } from "../src/experiment.js";
import { stm32f103c8 } from "../src/firmware-profile.js";
import { compareFirmware } from "../src/firmware-regression.js";

try {
    const [baselinePath, candidatePath, profileId, scenarioId, ...extra] = process.argv.slice(2);
    if (!baselinePath || !candidatePath || !profileId || !scenarioId || extra.length) {
        throw new Error("Usage: node host/cli/compare-firmware.js BASELINE.elf CANDIDATE.elf PROFILE SCENARIO");
    }
    const profile = stm32f103c8.id === profileId ? stm32f103c8 : { id: profileId, capabilities: [] };
    if (scenarioId !== adc1Publication.id) throw new Error(`Unknown scenario: ${scenarioId}`);
    const [baseline, candidate, wasm] = await Promise.all([
        readFile(baselinePath), readFile(candidatePath),
        readFile(new URL("../../tools/cortex-emu/wasm/dist/cortex_emu.wasm", import.meta.url)),
    ]);
    const { report, exitCode } = await compareFirmware({ wasm, baseline, candidate, profile, scenario: adc1Publication });
    console.log(JSON.stringify(report));
    process.exitCode = exitCode;
} catch (error) {
    console.error(error.message);
    process.exitCode = 2;
}