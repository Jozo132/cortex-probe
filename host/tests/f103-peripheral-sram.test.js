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

function build(t, name, digest, flags = []) {
    const gcc = spawnSync("arm-none-eabi-gcc", ["-dumpfullversion"], { encoding: "utf8" });
    if (gcc.stdout?.trim() !== evidence.gcc) {
        t.skip("Recorded image requires Arm GCC " + evidence.gcc);
        return null;
    }
    const dir = mkdtempSync(join(tmpdir(), "f103-sram-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const elf = join(dir, "agent.elf"), bin = join(dir, "agent.bin");
    const source = "targets/stm32f103c8/experiments/" + name;
    execFileSync("arm-none-eabi-gcc", [...flags, "-mcpu=cortex-m3", "-mthumb", "-Os", "-g0", "-Wall", "-Wextra", "-Werror",
        "-ffreestanding", "-nostdlib", "-T", "targets/stm32f103c8/experiments/peripheral-sram.ld", source + ".c", "-o", elf], { cwd: root });
    execFileSync("arm-none-eabi-objcopy", ["-O", "binary", elf, bin]);
    assert.equal(createHash("sha256").update(readFileSync(bin)).digest("hex"), digest);

    return readFileSync(elf);
}

test("F103 SRAM peripheral silicon replay and conditional WCET/RTA", async t => {
    const firmware = build(t, "peripheral-sram", evidence.binarySha256);
    if (!firmware) return;
    let words;
    const report = await wcet.analyzeFirmware({
        mcu: "stm32f103c8", firmware, clockHz: 8000000, cycles: 400000, tickIntervalCycles: 400000,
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

    assert.ok(Math.abs(words[111] - evidence.dma.cycles) + 1 <= 20);
    assert.ok(Math.abs(words[119] - evidence.dual.cycles) + 1 <= 22);
    evidence.adc.cyclesBySampleTime.forEach((elapsed, i) => assert.ok(Math.abs(words[69 + 4*i] - elapsed) + 1 <= 22));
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

const latency = JSON.parse(readFileSync(join(root, "evidence/stm32f103/peripheral-latency-20261225.json")));
for (const image of latency.images) {
    test("F103 peripheral completion windows " + (image.heldOut ? "held out" : "calibration"), async t => {
        const firmware = build(t, "peripheral-latency", image.sha256, image.heldOut ? ["-DHELD_OUT"] : []);
        if (!firmware) return;
        for (const { cfgr, cycles, polls } of image.settings) {
            let words;
            const report = await wcet.analyzeFirmware({
                mcu: "stm32f103c8", firmware, clockHz: 8000000, cycles: 60000, tickIntervalCycles: 60000,
                loopBounds: { "0x2000010a": 256 }, // observe() maximum, including timeouts
                beforeRun(api, handle) { api.cortex_emu_write32(handle, 0x40021004, cfgr); },
                onTick(api, handle) {
                    words = Array.from({ length: 58 }, (_, i) => api.cortex_emu_read32(handle, 0x20003000 + i * 4) >>> 0);
                },
            });
            assert.equal(report.faults, 0);
            assert.deepEqual(words.slice(0, 2), [0xf103a203, cfgr]);
            const tasks = [];
            for (const [index, name] of ["convert", "transfer"].entries()) {
                const routine = report.routines.find(r => r.name === name);
                assert.equal(routine.calls, index ? 6 : 8);
                assert.equal(routine.wcetClassification, "conditional-bound");
                assert.ok(routine.hybridWcetCycles >= routine.measuredWcetCycles);
                const base = 4 + 6 * index;
                const period = (latency.baselineCycles[2*index + 1] - latency.baselineCycles[2*index]) / 32;
                assert.equal(words[base + 3] - words[base], 32 * period);
                for (let i = index ? 8 : 0; i < (index ? 14 : 8); i++) {
                    const offset = 16 + 3*i;
                    assert.equal(words[offset + 2], index ? 0x77000 : 18);
                    for (const n of [polls[i]].flat()) assert.ok(Math.abs(n - words[offset + 1]) <= 1);
                    for (const n of [cycles[i]].flat()) {
                        assert.ok(Math.abs(n - words[offset]) + latency.resolutionCycles <= period,
                            name + " CFGR=" + cfgr + " sample " + i + " silicon=" + n + " modeled=" + words[offset]);
                        assert.ok(n <= routine.hybridWcetCycles);
                    }
                }
                tasks.push({ id: name, priority: index, wcetCycles: routine.calls * routine.hybridWcetCycles,
                    wcetClassification: routine.wcetClassification });
            }
            const total = tasks[0].wcetCycles + tasks[1].wcetCycles;
            const analyze = periodCycles => wcet.computeResponseTimeAnalysis(tasks.map(task => ({ ...task, periodCycles })));
            const batch = analyze(total);
            assert.equal(batch[1].responseCycles, total);
            assert.ok(batch.every(item => item.rtaStatus === "conditional" && item.schedulable));
            assert.equal(analyze(total - 1)[1].schedulable, false);
            t.diagnostic(JSON.stringify({ cfgr, total, tasks }));
        }
    });
}

test("F103 silent CAN mailbox, filter, interrupt and FIFO silicon replay", async t => {
    const can = JSON.parse(readFileSync(join(root, "evidence/stm32f103/can-loopback-20261225.json")));
    const firmware = build(t, "can-loopback", can.sha256);
    if (!firmware) return;
    for (const { cfgr, cycles } of can.timing) {
        let words;
        const report = await wcet.analyzeFirmware({
            mcu: "stm32f103c8", firmware, clockHz: 8000000, cycles: 100000, tickIntervalCycles: 100000,
            loopBounds: { "0x2000010e": 2048 }, // wait_status
            beforeRun(api, handle) { api.cortex_emu_write32(handle, 0x40021004, cfgr); },
            onTick(api, handle) {
                words = can.words.map((_, i) => api.cortex_emu_read32(handle, 0x20003000 + i * 4) >>> 0);
            },
        });
        assert.equal(report.faults, 0);
        const modeled = can.cycleIndices.map(i => words[i]);
        for (const i of can.cycleIndices) words[i] = null;
        assert.deepEqual(words, can.words);
        const frame = report.routines.find(r => r.name === "frame");
        assert.equal(frame.calls, 4);
        assert.equal(frame.wcetClassification, "conditional-bound");
        assert.ok(frame.hybridWcetCycles >= Math.max(...cycles, ...modeled, frame.measuredWcetCycles));
        const task = { id: "frame", priority: 0, wcetCycles: frame.hybridWcetCycles,
            wcetClassification: frame.wcetClassification, periodCycles: frame.hybridWcetCycles };
        const [response] = wcet.computeResponseTimeAnalysis([task]);
        assert.equal(response.rtaStatus, "conditional");
        assert.equal(response.responseCycles, frame.hybridWcetCycles);
        t.diagnostic(JSON.stringify({ cfgr, cycles, modeled, bound: frame.hybridWcetCycles }));
    }
});

test("F103 watchdog warning, early refresh and expiry across APB1 clocks", async t => {
    const record = JSON.parse(readFileSync(join(root, "evidence/stm32f103/watchdog-sram-20261225.json")));
    const firmware = build(t, "watchdog-sram", record.sha256);
    if (!firmware) return;
    for (const { test: mode, cfgr, csr, words, dwt } of record.cases) {
        let actual;
        const report = await wcet.analyzeFirmware({
            mcu: "stm32f103c8", firmware, clockHz: 8000000, cycles: 90000, tickIntervalCycles: 90000,
            loopBounds: { "0x2000014e": 8192 },
            beforeRun(api, h) {
                // Idle after a system reset so the SRAM record remains intact.
                api.cortex_emu_load_flash(h, 0, 0x20005000);
                api.cortex_emu_load_flash(h, 4, 0x08000009);
                api.cortex_emu_load_flash(h, 8, 0xe7fee7fe);
                api.cortex_emu_write32(h, 0x40021004, cfgr);
                api.cortex_emu_write32(h, 0x20003004, mode);
            },
            onTick(api, h) {
                actual = words.map((_, i) => api.cortex_emu_read32(h, 0x20003000 + i * 4) >>> 0);
                assert.equal(api.cortex_emu_read32(h, 0x40021024) >>> 0, csr);
                assert.equal(api.cortex_emu_get_reg(h, 15), 0x08000008);
            },
        });
        assert.equal(report.faults, 0);
        const elapsed = actual[5];
        actual[5] = null;
        assert.deepEqual(actual, words);
        t.diagnostic(JSON.stringify({ mode, cfgr, elapsed, dwt }));
        if (mode === 3) assert.equal(elapsed, 51167); // Nominal LSI only
        if (mode !== 1) continue; // Reset interrupted these calls.
        const divider = new Map([[0, 1], [1024, 2], [1280, 4]]).get(cfgr);
        assert.equal(elapsed, 3 * 4096 * divider + 11);
        const routine = report.routines.find(r => r.name === "window_watchdog");
        assert.equal(routine.wcetClassification, "conditional-bound");
        assert.ok(routine.hybridWcetCycles >= Math.max(...dwt, routine.measuredWcetCycles));
        const [response] = wcet.computeResponseTimeAnalysis([{
            id: "window_watchdog", priority: 0, periodCycles: routine.hybridWcetCycles,
            deadlineCycles: 4 * 4096 * divider, wcetCycles: routine.hybridWcetCycles,
            wcetClassification: routine.wcetClassification,
        }]);
        assert.equal(response.rtaStatus, "conditional");
        assert.equal(response.schedulable, false);
    }
});
