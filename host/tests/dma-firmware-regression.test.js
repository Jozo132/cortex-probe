import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { dmaChannelReuse } from "../src/dma-firmware-scenario.js";
import { stm32f103c8 } from "../src/firmware-profile.js";
import { compareFirmware } from "../src/firmware-regression.js";

const root = new URL("../../", import.meta.url);
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const source = "targets/stm32f103c8/experiments/dma-channel-reuse";

test("DMA channel reuse publishes both copies and buffer guards through the indexed mailbox", async context => {
    assert.deepEqual(dmaChannelReuse.evidence.physicallyBacked.predicates,
        ["sram-addressability", "sram-pattern-readback"]);
    assert.deepEqual(dmaChannelReuse.evidence.offlineOnly, [
        "dma-channel-reuse-after-completion",
        "two-destination-copies",
        "source-and-destination-guard-preservation",
        "transfer-completion-count",
    ]);

    const toolchain = spawnSync("arm-none-eabi-gcc", ["--version"]);
    if (toolchain.error?.code === "ENOENT") return context.skip("arm-none-eabi-gcc not installed");
    assert.equal(toolchain.status, 0, String(toolchain.stderr));
    const wasmPath = process.env.CORTEX_EMU_WASM;
    if (!wasmPath) return context.skip("CORTEX_EMU_WASM must point to the pinned parent artifact");
    const wasm = await readFile(wasmPath).catch(error => {
        if (error.code === "ENOENT") return undefined;
        throw error;
    });
    if (!wasm) return context.skip(`Pinned emulator artifact not available: ${wasmPath}`);

    const directory = await mkdtemp(join(tmpdir(), "probe-dma-reuse-elf-"));
    context.after(() => rm(directory, { recursive: true, force: true }));
    const baselinePath = join(directory, "baseline.elf"), candidatePath = join(directory, "candidate.elf");
    for (const [path, defines] of [[baselinePath, ["-DDMA_CHANNEL_REUSE_BASELINE"]], [candidatePath, []]]) {
        const built = spawnSync("arm-none-eabi-gcc", ["-mcpu=cortex-m3", "-mthumb", "-Os", "-ffreestanding", "-nostdlib",
            "-Wl,--build-id=none", "-T", `${source}.ld`, "-DDMA_EMULATOR_SHIM", ...defines, `${source}.c`, "-o", path],
        { cwd: fileURLToPath(root) });
        assert.equal(built.status, 0, String(built.stderr));
    }
    const baseline = await readFile(baselinePath), candidate = await readFile(candidatePath);
    const profile = {
        ...stm32f103c8,
        capabilities: [...stm32f103c8.capabilities, "dma-memory-to-memory"],
        applyStimulus: () => {},
    };
    const result = await compareFirmware({ wasm, baseline, candidate, profile, scenario: dmaChannelReuse });
    assert.equal(sha256(wasm), "863ec19475af0a5cb85f6ad5a84bbe713c832c0c4a4e23ce0eb79279b5e60e00");
    assert.equal(result.exitCode, 0);
    assert.equal(result.report.wasmSha256, sha256(wasm));
    assert.equal(result.report.baseline.verdict, "fail");
    assert.equal(result.report.candidate.verdict, "pass");
    assert.deepEqual(result.report.candidate.observations, Object.fromEntries(dmaChannelReuse.observations));
    assert.deepEqual(result.report.firstUnexpectedDifference, {
        image: "baseline", observation: "second-destination-0", expected: 0x13579bdf, actual: 0xcccccccc,
    });
    assert.equal(result.report.baselineControl.verdict, "pass");
});