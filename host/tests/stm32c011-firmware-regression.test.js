import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { stm32c011TimerStartStop } from "../src/stm32c011-timer-scenario.js";
import { stm32c011 } from "../src/stm32c011-profile.js";
import { compareFirmware } from "../src/firmware-regression.js";

const root = new URL("../../", import.meta.url);
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

test("STM32C011 timer firmware uses the pinned emulator and compareFirmware contract", async context => {
    const toolchain = spawnSync("arm-none-eabi-gcc", ["--version"]);
    if (toolchain.error?.code === "ENOENT") return context.skip("arm-none-eabi-gcc not installed");
    assert.equal(toolchain.status, 0, String(toolchain.stderr));
    const wasm = await readFile(new URL("tools/cortex-emu/wasm/dist/cortex_emu.wasm", root)).catch(error => {
        if (error.code !== "ENOENT") throw error;
    });
    if (!wasm) return context.skip("pinned WASM artifact not available");
    const directory = await mkdtemp(join(tmpdir(), "probe-stm32c011-timer-"));
    context.after(() => rm(directory, { recursive: true, force: true }));
    const baselinePath = join(directory, "baseline.elf");
    const candidatePath = join(directory, "candidate.elf");
    const source = "targets/stm32c011/experiments/timer-start-stop";
    for (const [path, defines] of [[baselinePath, ["-DSTM32C011_BASELINE"]], [candidatePath, []]]) {
        const built = spawnSync("arm-none-eabi-gcc", ["-mcpu=cortex-m0plus", "-mthumb", "-Os", "-ffreestanding",
            "-nostdlib", "-Wl,--build-id=none", "-T", `${source}.ld`, ...defines, `${source}.c`, "-o", path], { cwd: root });
        assert.equal(built.status, 0, String(built.stderr));
    }

    const baseline = await readFile(baselinePath);
    const candidate = await readFile(candidatePath);
    const inputs = { wasm, baseline, candidate, profile: stm32c011, scenario: stm32c011TimerStartStop };
    const result = await compareFirmware(inputs);
    assert.equal(result.exitCode, 0);
    assert.equal(result.report.profile, stm32c011.id);
    assert.equal(result.report.scenario, stm32c011TimerStartStop.id);
    assert.equal(result.report.wasmSha256, sha256(wasm));
    assert.equal(result.report.baseline.verdict, "fail");
    assert.equal(result.report.candidate.verdict, "pass");
    assert.deepEqual(result.report.baseline.observations, {
        "start-readback": 0,
        "counter-advanced": 0,
        "stop-readback": 1,
        "stable-stopped-read": 1,
    });
    assert.deepEqual(result.report.candidate.observations, {
        "start-readback": 1,
        "counter-advanced": 1,
        "stop-readback": 1,
        "stable-stopped-read": 1,
    });
    assert.deepEqual(result.report.firstUnexpectedDifference, {
        image: "baseline", observation: "start-readback", expected: 1, actual: 0,
    });
    assert.equal(result.report.baselineControl.verdict, "pass");
    assert.deepEqual(result.report.baselineControl.repeat.observations, result.report.baseline.observations);

    const unsupported = await compareFirmware({ ...inputs, profile: { ...stm32c011, capabilities: [] } });
    assert.equal(unsupported.exitCode, 2);
    assert.equal(unsupported.report.candidate.verdict, "unsupported");
    assert.deepEqual(unsupported.report.candidate.missing, ["tim3-start-stop", "sram-mailbox"]);
});