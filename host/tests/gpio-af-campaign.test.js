import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { GAF_OP, generateCampaign } from "../src/gpio-af-generator.js";
import { createEmuSession, runCaseInEmu } from "../src/gpio-af-replay.js";

test("generator produces deterministic, ownership-safe smoke/full/held-out plans with A-B-A controls", () => {
    const smoke = generateCampaign({ seed: 12345, mode: "smoke" });
    const fullA = generateCampaign({ seed: 12345, mode: "full" });
    const fullB = generateCampaign({ seed: 12345, mode: "full" });
    const heldOut = generateCampaign({ seed: 987654321, mode: "held-out" });

    assert.ok(smoke.cases.length >= 30 && smoke.cases.length < fullA.cases.length);
    assert.deepEqual(fullA.cases.map(c => c.id), fullB.cases.map(c => c.id));
    assert.notDeepEqual(fullA.cases.map(c => c.id), heldOut.cases.map(c => c.id));
    assert.ok(fullA.cases.some(c => c.meta?.abaOf), "Full campaign must include A-B-A controls");
    for (const c of fullA.cases) {
        assert.equal(c.expectMask & ~0xffff, 0, `Case ${c.id} must stay within D0-D15`);
        if (c.probeDrive) assert.ok(c.phase.startsWith("locked-"), `Case ${c.id} drives without locked inputs`);
    }
    const single = generateCampaign({ seed: 12345, mode: "full", caseId: "tim2-etr-extclk2-pa0" });
    assert.equal(single.cases.length, 1);
    assert.equal(single.cases[0].id, "tim2-etr-extclk2-pa0");
});

test("resident GPIO/AF agent executes cleanly in cortex-emu WASM for core opcodes", async context => {
    for (const command of ["make", "arm-none-eabi-gcc", "arm-none-eabi-objcopy", "arm-none-eabi-nm"]) {
        const check = spawnSync(command, ["--version"]);
        if (check.error?.code === "ENOENT") return context.skip(`${command} not installed`);
        assert.equal(check.status, 0, String(check.stderr));
    }
    const directory = await mkdtemp(join(tmpdir(), "probe-gpio-af-agent-"));
    context.after(() => rm(directory, { recursive: true, force: true }));
    const makefile = fileURLToPath(new URL("../../targets/stm32f103c8/gpio-af-agent/Makefile", import.meta.url));
    const built = spawnSync("make", ["-f", makefile, `OUT_DIR=${directory}`]);
    assert.equal(built.status, 0, `${built.stdout}\n${built.stderr}`);
    const binary = await readFile(join(directory, "agent.bin"));
    const { emu } = await createEmuSession();
    const plan = generateCampaign({ seed: 42, mode: "smoke" });
    const sampleIds = ["gpio-pp-high-D0", "gpio-lock-unlocked-check", "exti-swier-L0", "rcc-mco-hsi-pa8"];
    for (const id of sampleIds) {
        const c = plan.cases.find(x => x.id === id);
        assert.ok(c, `Missing smoke case ${id}`);
        const res = runCaseInEmu(emu, binary, c);
        assert.equal(res.completed, true, `Emulator did not complete ${id}`);
        assert.equal(res.result.status, 0, `Agent returned non-zero status on ${id}`);
    }
});
