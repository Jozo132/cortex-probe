import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { adc1Publication } from "../src/experiment.js";
import { stm32f103c8 } from "../src/firmware-profile.js";
import { compareFirmware } from "../src/firmware-regression.js";

const root = new URL("../../", import.meta.url);
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

test("firmware ELFs publish ADC1 results from reset on the pinned WASM", async context => {
    const toolchain = spawnSync("arm-none-eabi-gcc", ["--version"]);
    if (toolchain.error?.code === "ENOENT") return context.skip("arm-none-eabi-gcc not installed");
    assert.equal(toolchain.status, 0, String(toolchain.stderr));
    const wasm = await readFile(new URL("tools/cortex-emu/wasm/dist/cortex_emu.wasm", root)).catch(error => {
        if (error.code !== "ENOENT") throw error;
    });
    if (!wasm) return context.skip("emulator WASM artifact not available");

    const directory = await mkdtemp(join(tmpdir(), "probe-adc1-elf-"));
    context.after(() => rm(directory, { recursive: true, force: true }));
    const baselinePath = join(directory, "baseline.elf"), candidatePath = join(directory, "candidate.elf");
    const sources = "targets/stm32f103c8/experiments/adc1-publication";
    for (const [path, defines] of [[baselinePath, ["-DADC1_BASELINE"]], [candidatePath, []]]) {
        const built = spawnSync("arm-none-eabi-gcc", ["-mcpu=cortex-m3", "-mthumb", "-Os", "-ffreestanding", "-nostdlib",
            "-Wl,--build-id=none", "-T", `${sources}.ld`, ...defines, `${sources}.c`, "-o", path], { cwd: root });
        assert.equal(built.status, 0, String(built.stderr));
    }
    const baseline = await readFile(baselinePath), candidate = await readFile(candidatePath);
    const scenarioFile = join(directory, "compare.json");
    await writeFile(scenarioFile, JSON.stringify({firmware:{profile:stm32f103c8.id,experiment:adc1Publication,
        baseline:"candidate.elf",candidate:"baseline.elf"}}));
    const regression = spawnSync(process.execPath,[fileURLToPath(new URL("host/cli/cortex-probe.js", root)),
        "hil","compare",scenarioFile],{encoding:"utf8"});
    assert.equal(regression.status,1,regression.stderr);
    const evidence = JSON.parse(regression.stdout);
    assert.equal(evidence.baseline.verdict,"pass");
    assert.equal(evidence.candidate.verdict,"fail");
    assert.equal(evidence.firstUnexpectedDifference.actual,701);
    const inputs = { wasm, baseline, candidate, profile: stm32f103c8, scenario: adc1Publication };

    const cli = spawnSync(process.execPath, [fileURLToPath(new URL("host/cli/compare-firmware.js", root)),
        baselinePath, candidatePath, stm32f103c8.id, adc1Publication.id], { encoding: "utf8" });
    assert.equal(cli.status, 0, cli.stderr);
    const report = JSON.parse(cli.stdout);
    assert.equal(report.profile, stm32f103c8.id);
    assert.equal(report.scenario, adc1Publication.id);
    assert.equal(report.wasmSha256, sha256(wasm));
    assert.equal(report.baseline.sha256, sha256(baseline));
    assert.equal(report.candidate.sha256, sha256(candidate));
    assert.equal(report.baseline.verdict, "fail");
    assert.equal(report.candidate.verdict, "pass");
    assert.deepEqual(report.baseline.observations, { "boot-marker": 1, "published-sample": 701, "conversion-count": 1 });
    assert.deepEqual(report.candidate.observations, { ...report.baseline.observations, "published-sample": 1501 });
    assert.deepEqual(report.firstUnexpectedDifference, { image: "baseline", observation: "published-sample", expected: 1501, actual: 701 });
    assert.equal(report.baselineControl.verdict, "pass");
    assert.deepEqual(report.baselineControl.repeat.observations, report.baseline.observations);

    for (const [changes, verdict, exitCode] of [
        [{ candidate: baseline }, "fail", 1],
        [{ candidate: Buffer.from("not an ELF") }, "invalid-elf", 2],
        [{ profile: { ...stm32f103c8, capabilities: [] } }, "unsupported", 2],
        [{ scenario: { ...adc1Publication, cycleLimit: 1 } }, "timeout", 2],
        [{ scenario: { ...adc1Publication, observations: [...adc1Publication.observations, ["missing", 0]] } }, "missing-observation", 2],
    ]) {
        const result = await compareFirmware({ ...inputs, ...changes });
        assert.equal(result.exitCode, exitCode, verdict);
        assert.equal(result.report.candidate.verdict, verdict);
        if (verdict === "missing-observation") {
            assert.deepEqual(result.report.candidate.firstUnexpectedDifference, { observation: "missing", expected: 0, actual: null });
        }
    }
});