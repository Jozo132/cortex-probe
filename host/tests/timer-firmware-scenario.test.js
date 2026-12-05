import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { timerStartStop } from "../src/timer-firmware-scenario.js";
import { stm32f103c8 } from "../src/firmware-profile.js";
import { compareFirmware } from "../src/firmware-regression.js";

const root = new URL("../../", import.meta.url);
const wasmPath = "/mnt/data700/Documents/GitHub/cortex-probe/tools/cortex-emu/wasm/dist/cortex_emu.wasm";
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const timerProfile = { ...stm32f103c8, capabilities: [...stm32f103c8.capabilities, "tim2-start-stop"] };

test("TIM2 start/stop firmware comparison distinguishes a running baseline", async context => {
    const toolchain = spawnSync("arm-none-eabi-gcc", ["--version"]);
    if (toolchain.error?.code === "ENOENT") return context.skip("arm-none-eabi-gcc not installed");
    assert.equal(toolchain.status, 0, String(toolchain.stderr));
    const wasm = await readFile(wasmPath).catch(error => {
        if (error.code !== "ENOENT") throw error;
    });
    if (!wasm) return context.skip("parent emulator WASM artifact not available");
    assert.equal(sha256(wasm), "863ec19475af0a5cb85f6ad5a84bbe713c832c0c4a4e23ce0eb79279b5e60e00");

    const directory = await mkdtemp(join(tmpdir(), "probe-tim2-elf-"));
    context.after(() => rm(directory, { recursive: true, force: true }));
    const baselinePath = join(directory, "baseline.elf"), candidatePath = join(directory, "candidate.elf");
    const source = "targets/stm32f103c8/experiments/timer-start-stop";
    for (const [path, defines] of [[baselinePath, ["-DTIM2_BASELINE"]], [candidatePath, []]]) {
        const built = spawnSync("arm-none-eabi-gcc", ["-mcpu=cortex-m3", "-mthumb", "-Os", "-ffreestanding", "-nostdlib",
            "-Wl,--build-id=none", "-T", `${source}.ld`, ...defines, `${source}.c`, "-o", path], { cwd: root });
        assert.equal(built.status, 0, String(built.stderr));
    }
    const baseline = await readFile(baselinePath), candidate = await readFile(candidatePath);
    const result = await compareFirmware({ wasm, baseline, candidate, profile: timerProfile, scenario: timerStartStop });
    assert.equal(result.exitCode, 0);
    assert.equal(result.report.profile, timerProfile.id);
    assert.equal(result.report.scenario, timerStartStop.id);
    assert.equal(result.report.baseline.verdict, "fail");
    assert.equal(result.report.baseline.firstUnexpectedDifference.observation, "stop-readback");
    assert.deepEqual(result.report.candidate.observations, {
        "start-readback": 1,
        "counter-advanced": 1,
        "stop-readback": 1,
        "stable-stopped-read": 1,
    });
    assert.equal(result.report.candidate.verdict, "pass");
    assert.equal(result.report.baselineControl.verdict, "pass");
});