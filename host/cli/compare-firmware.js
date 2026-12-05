import { readFile } from "node:fs/promises";
import { dmaChannelReuse } from "../src/dma-firmware-scenario.js";
import { adc1Publication } from "../src/experiment.js";
import { stm32f103c8 } from "../src/firmware-profile.js";
import { compareFirmware } from "../src/firmware-regression.js";
import { stm32c011 } from "../src/stm32c011-profile.js";
import { stm32c011TimerStartStop } from "../src/stm32c011-timer-scenario.js";
import { timerStartStop } from "../src/timer-firmware-scenario.js";

const profiles = [stm32f103c8, stm32c011];
const scenarios = [adc1Publication, timerStartStop, dmaChannelReuse, stm32c011TimerStartStop];

try {
    const [baselinePath, candidatePath, profileId, scenarioId, ...extra] = process.argv.slice(2);
    if (!baselinePath || !candidatePath || !profileId || !scenarioId || extra.length) {
        throw new Error("Usage: node host/cli/compare-firmware.js BASELINE.elf CANDIDATE.elf PROFILE SCENARIO");
    }
    const profile = profiles.find(entry => entry.id === profileId) ?? { id: profileId, capabilities: [] };
    const scenario = scenarios.find(entry => entry.id === scenarioId);
    if (!scenario) throw new Error(`Unknown scenario: ${scenarioId}`);
    const [baseline, candidate, wasm] = await Promise.all([
        readFile(baselinePath), readFile(candidatePath),
        readFile(new URL("../../tools/cortex-emu/wasm/dist/cortex_emu.wasm", import.meta.url)),
    ]);
    const { report, exitCode } = await compareFirmware({ wasm, baseline, candidate, profile, scenario });
    console.log(JSON.stringify(report));
    process.exitCode = exitCode;
} catch (error) {
    console.error(error.message);
    process.exitCode = 2;
}