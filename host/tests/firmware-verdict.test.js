import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const root = new URL("../../", import.meta.url);
const wasmPath = new URL("tools/cortex-emu/wasm/dist/cortex_emu.wasm", root);
const sourcePath = new URL("targets/stm32f103c8/experiments/firmware-verdict.c", root);
const linkerPath = new URL("targets/stm32f103c8/experiments/adc1-publication.ld", root);
const cliPath = fileURLToPath(new URL("../cli/compare-firmware.js", import.meta.url));
const profile = "stm32f103c8";
const scenario = "adc1-publication-v1";
const pinnedWasmSha256 = "863ec19475af0a5cb85f6ad5a84bbe713c832c0c4a4e23ce0eb79279b5e60e00";

const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

function compileFixture(output, ...defines) {
    const result = spawnSync("arm-none-eabi-gcc", ["-mcpu=cortex-m3", "-mthumb", "-Os", "-ffreestanding", "-nostdlib",
        "-Wl,--build-id=none", "-T", fileURLToPath(linkerPath), ...defines, fileURLToPath(sourcePath), "-o", output], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
}

function runCli(baseline, candidate) {
    const result = spawnSync(process.execPath, [cliPath, baseline, candidate, profile, scenario], { encoding: "utf8" });
    assert.equal(result.stderr, "");
    return { result, report: JSON.parse(result.stdout) };
}

test("firmware verdict CLI covers pass, candidate failure, precedence, incompleteness, and deterministic reruns", async context => {
    const toolchain = spawnSync("arm-none-eabi-gcc", ["--version"]);
    if (toolchain.error?.code === "ENOENT") return context.skip("arm-none-eabi-gcc not installed");
    assert.equal(toolchain.status, 0, String(toolchain.stderr));

    const wasm = await readFile(wasmPath);
    assert.equal(sha256(wasm), pinnedWasmSha256);
    const directory = await mkdtemp(join(tmpdir(), "probe-verdict-"));
    context.after(() => rm(directory, { recursive: true, force: true }));
    const paths = Object.fromEntries(["pass", "bad-sample", "bad-boot", "incomplete"].map(name => [name, join(directory, `${name}.elf`)]));
    compileFixture(paths.pass);
    compileFixture(paths["bad-sample"], "-DVERDICT_UNRELATED_REGRESSION");
    compileFixture(paths["bad-boot"], "-DVERDICT_BASELINE_DIFFERENCE");
    compileFixture(paths.incomplete, "-DVERDICT_INCOMPLETE");

    const passing = runCli(paths.pass, paths.pass);
    assert.equal(passing.result.status, 0);
    assert.equal(passing.report.wasmSha256, pinnedWasmSha256);
    assert.equal(passing.report.baseline.verdict, "pass");
    assert.equal(passing.report.candidate.verdict, "pass");
    assert.equal(passing.report.firstUnexpectedDifference, null);
    assert.equal(passing.report.baselineControl.verdict, "pass");
    assert.deepEqual(runCli(paths.pass, paths.pass).report, passing.report);

    const failing = runCli(paths.pass, paths["bad-sample"]);
    assert.equal(failing.result.status, 1);
    assert.equal(failing.report.baseline.verdict, "pass");
    assert.equal(failing.report.candidate.verdict, "fail");
    assert.deepEqual(failing.report.firstUnexpectedDifference, {
        image: "candidate", observation: "published-sample", expected: 1501, actual: 701,
    });
    assert.equal(failing.report.baselineControl.verdict, "pass");
    assert.deepEqual(runCli(paths.pass, paths["bad-sample"]).report, failing.report);

    const regressionAlongsideFix = runCli(paths["bad-boot"], paths["bad-sample"]);
    assert.equal(regressionAlongsideFix.result.status, 1);
    assert.equal(regressionAlongsideFix.report.baseline.verdict, "fail");
    assert.equal(regressionAlongsideFix.report.candidate.verdict, "fail");
    assert.deepEqual(regressionAlongsideFix.report.firstUnexpectedDifference, {
        image: "candidate", observation: "published-sample", expected: 1501, actual: 701,
    });
    assert.equal(regressionAlongsideFix.report.baselineControl.verdict, "pass");

    const incomplete = runCli(paths.pass, paths.incomplete);
    assert.equal(incomplete.result.status, 2);
    assert.equal(incomplete.report.baseline.verdict, "pass");
    assert.equal(incomplete.report.candidate.verdict, "timeout");
    assert.equal(incomplete.report.firstUnexpectedDifference, null);
});
