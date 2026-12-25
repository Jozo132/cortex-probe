import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import wcet from "../../tools/cortex-emu/scripts/wcet.cjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const evidence = JSON.parse(readFileSync(join(root, "evidence/stm32f103/peripheral-sram-20261225.json")));

// Loop headers in the recorded image, checked against the binary digest below.
// Bounds follow the C poll limits, including the timeout path.
const loopBounds = {
    "0x2000013a": 128, "0x20000190": 128, "0x2000021c": 128,
    "0x2000029a": 80, "0x200002ac": 512, "0x200002cc": 512, "0x200002ee": 128,
    "0x20000372": 2048, "0x200003b6": 100000,
};

test("F103 SRAM peripheral silicon replay and conditional WCET/RTA", async t => {
    const gcc = spawnSync("arm-none-eabi-gcc", ["-dumpfullversion"], { encoding: "utf8" });
    if (gcc.stdout?.trim() !== evidence.gcc) return t.skip("Recorded image requires Arm GCC " + evidence.gcc);
    const dir = mkdtempSync(join(tmpdir(), "f103-sram-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const elf = join(dir, "agent.elf"), bin = join(dir, "agent.bin");
    const source = "targets/stm32f103c8/experiments/peripheral-sram";
    execFileSync("arm-none-eabi-gcc", ["-mcpu=cortex-m3", "-mthumb", "-Os", "-g0", "-Wall", "-Wextra", "-Werror",
        "-ffreestanding", "-nostdlib", "-T", source + ".ld", source + ".c", "-o", elf], { cwd: root });
    execFileSync("arm-none-eabi-objcopy", ["-O", "binary", elf, bin]);
    assert.equal(createHash("sha256").update(readFileSync(bin)).digest("hex"), evidence.binarySha256);

    let words;
    const report = await wcet.analyzeFirmware({
        mcu: "stm32f103c8", firmware: readFileSync(elf), clockHz: 8000000, cycles: 400000, tickIntervalCycles: 400000,
        loopBounds,
        beforeRun(api, handle) {
            api.cortex_emu_write32(handle, 0x2000300c, Number(evidence.flash.page));
            api.cortex_emu_set_adc_channel_value(handle, 0, 0x345);
            api.cortex_emu_set_adc_channel_value(handle, 1, 0x789);
        },
        onTick(api, handle) {
            words = Array.from({ length: 123 }, (_, i) => api.cortex_emu_read32(handle, 0x20003000 + i * 4) >>> 0);
        },
    });
    assert.equal(report.faults, 0);
    assert.deepEqual(words.slice(0, 4), [0xf103a203, 0x1e0001, 0x1e0001, 0]);
    // Exclude DWT deltas and uncontrolled analog codes. Check the packed slave separately.
    const excluded = new Set([101, 104, 111, 119, 121, 122]);
    for (let i = 5; i < 100; i += 4) excluded.add(i);
    for (let i = 70; i < 100; i += 4) excluded.add(i);
    const stable = words.filter((_, i) => !excluded.has(i));
    assert.equal(stable.length, 85);
    const bytes = Buffer.alloc(4 * stable.length);
    stable.forEach((value, i) => bytes.writeUInt32LE(value, 4 * i));
    assert.equal(createHash("sha256").update(bytes).digest("hex"), evidence.functional85WordsLeSha256);

    const tasks = [];
    function check(name, calls, observed, modeled) {
        const routine = report.routines.find(r => r.name === name);
        assert.equal(routine.calls, calls);
        assert.equal(routine.wcetClassification, "conditional-bound");
        assert.ok(routine.hybridWcetCycles >= Math.max(...observed, ...modeled, routine.measuredWcetCycles));
        assert.ok(modeled.every(n => n > 0));
        t.diagnostic(JSON.stringify({ name, observed, modeled, bound: routine.hybridWcetCycles }));
        tasks.push({ id: name, priority: tasks.length, wcetCycles: calls * routine.hybridWcetCycles,
            wcetClassification: routine.wcetClassification });
    }
    for (let i = 0; i < 16; ++i) assert.deepEqual([words[4 + 4*i], words[7 + 4*i]], evidence.spi.sr);
    check("spi_frame", 16, evidence.spi.cyclesByWidth, Array.from({ length: 16 }, (_, i) => words[5 + 4*i]));
    assert.deepEqual([words[110], words[112]], [evidence.dma.isr, evidence.dma.sr]);
    check("spi_dma", 1, [evidence.dma.cycles], [words[111]]);
    for (let i = 0; i < 8; ++i) {
        assert.deepEqual([words[68 + 4*i], words[71 + 4*i]], evidence.adc.sr);
        assert.equal(words[70 + 4*i], 0x345);
    }
    check("adc_sample", 8, evidence.adc.cyclesBySampleTime, Array.from({ length: 8 }, (_, i) => words[69 + 4*i]));
    assert.deepEqual([words[118], words[120]], evidence.dual.sr);
    assert.equal(words[121], 0x03450789);
    assert.equal(words[122], words[121] >>> 16);
    check("adc_pair", 1, [evidence.dual.cycles], [words[119]]);
    assert.deepEqual([words[100], words[103]], evidence.flash.sr);
    assert.deepEqual([words[102], words[105], words[106]], [Number(evidence.flash.programWord), 0xffffffff, evidence.flash.cr]);
    check("flash_test", 1, evidence.flash.cycles, [words[101], words[104]]);

    // A synthetic synchronous release of each group at the minimum common period.
    // Includes higher-priority interference, excludes startup and interrupt overhead.
    const total = tasks.reduce((sum, task) => sum + task.wcetCycles, 0);
    const batch = wcet.computeResponseTimeAnalysis(tasks.map(task => ({ ...task, periodCycles: total })));
    assert.equal(batch.at(-1).responseCycles, total);
    assert.ok(batch.every(item => item.rtaStatus === "conditional" && item.schedulable));
    t.diagnostic("Conditional common-period boundary in cycles = " + total);

    // Check isolated boundaries and fail closed on missing release information.
    for (const task of tasks) {
        const analyze = periodCycles => wcet.computeResponseTimeAnalysis([{ ...task, periodCycles }])[0];
        assert.equal(analyze(null).schedulable, false);
        assert.equal(analyze(task.wcetCycles - 1).schedulable, false);
        const boundary = analyze(task.wcetCycles);
        assert.equal(boundary.rtaStatus, "conditional");
        assert.equal(boundary.responseCycles, task.wcetCycles);
        assert.equal(boundary.schedulable, true);
    }
});
