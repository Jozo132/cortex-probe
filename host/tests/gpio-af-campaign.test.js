import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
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

test("resident GPIO/AF agent executes cleanly in cortex-emu WASM for core opcodes", async () => {
    const binary = await readFile(new URL("../../build/gpio-af-agent/agent.bin", import.meta.url));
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
