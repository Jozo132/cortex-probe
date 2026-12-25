import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { parseMacroV3 } from "../src/macro-v3.js";
import { replayModule } from "../src/module-emu.js";
import { buildModule } from "../tools/build-module.mjs";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, "../..");
const WASM_PATH = path.join(ROOT, "tools/cortex-emu/wasm/dist/cortex_emu.wasm");
const CALIBRATION_PATH = path.join(ROOT, "evidence/rp2350/firmware-wcet-rta-calibration.json");
const EXAMPLES_DIR = path.join(ROOT, "modules/examples");
const wcet = require(path.join(ROOT, "tools/cortex-emu/scripts/wcet.cjs"));

const CLOCK_HZ = 150_000_000;
const CYCLES_PER_MS = CLOCK_HZ / 1000; // 150,000 cycles/ms
const MODULE_LOAD_ADDR = 0x20008400;

function hasToolchainAndWasm() {
    if (!fs.existsSync(WASM_PATH)) return "cortex_emu.wasm not built";
    const gcc = spawnSync("arm-none-eabi-gcc", ["--version"]);
    if (gcc.error?.code === "ENOENT" || gcc.status !== 0) return "arm-none-eabi-gcc not installed";
    return null;
}

function buildCoreFirmwareElf(workDir) {
    const ldPath = path.join(workDir, "core.ld");
    const entryPath = path.join(workDir, "entry.c");
    const buildIdDir = path.join(workDir, "gen");
    const elfPath = path.join(workDir, "cortex_probe_core.elf");
    fs.mkdirSync(buildIdDir, { recursive: true });
    fs.writeFileSync(path.join(buildIdDir, "build_id.h"), '#define PROBE_BUILD_ID "wcet-rta-test"\n');
    fs.writeFileSync(ldPath, [
        "MEMORY { RAM (rwx) : ORIGIN = 0x20000000, LENGTH = 64K }",
        "ENTRY(_start)",
        "SECTIONS {",
        "  .text : { *(.text*) *(.rodata*) } > RAM",
        "  .data : { *(.data*) } > RAM",
        "  .bss (NOLOAD) : { *(.bss*) *(COMMON) } > RAM",
        "}",
    ].join("\n"));
    fs.writeFileSync(entryPath, [
        "#include <stddef.h>",
        "#include <stdint.h>",
        '#include "protocol/wire.h"',
        '#include "protocol/dispatch.h"',
        '#include "macro/module.h"',
        "void *memset(void *d, int c, size_t n){uint8_t *p=d;while(n--)*p++=(uint8_t)c;return d;}",
        "void *memcpy(void *d, const void *s, size_t n){uint8_t *a=d;const uint8_t *b=s;while(n--)*a++=*b++;return d;}",
        "int memcmp(const void *a, const void *b, size_t n){const uint8_t *p=a,*q=b;while(n--){if(*p!=*q)return *p-*q;p++;q++;}return 0;}",
        "static probe_state st; static probe_reply rep; static probe_rx rx; static uint8_t fr[PROBE_MAX_FRAME];",
        "void _start(void){",
        "  probe_packet req = {PROBE_VERSION, 0, CMD_INFO, 1, 0, NULL};",
        "  probe_dispatch(&st, &req, &rep, 1000);",
        "  size_t n = probe_encode(&req, fr);",
        "  for (size_t i = 0; i < n; ++i) probe_receive(&rx, fr[i], &req);",
        "  (void)probe_crc32(fr, n);",
        "  (void)probe_macro_validate(fr, n, 0x20008400u);",
        "}",
    ].join("\n"));

    const sources = [
        entryPath,
        path.join(ROOT, "firmware/protocol/wire.c"),
        path.join(ROOT, "firmware/protocol/dispatch.c"),
        path.join(ROOT, "firmware/resource/manager.c"),
        path.join(ROOT, "firmware/board/gpio_lease.c"),
        path.join(ROOT, "firmware/safety/session.c"),
        path.join(ROOT, "firmware/scheduler/timing.c"),
        path.join(ROOT, "firmware/macro/module.c"),
    ];
    const res = spawnSync("arm-none-eabi-gcc", [
        "-mcpu=cortex-m33", "-mthumb", "-O1", "-fno-jump-tables", "-fno-optimize-sibling-calls", "-ffreestanding", "-nostdlib",
        `-I${path.join(ROOT, "firmware")}`,
        `-I${buildIdDir}`,
        "-DPROBE_PROFILE_CONNECTED=1",
        "-DPROBE_RUNTIME_PINOUT=1",
        '-DPROBE_PROFILE_NAME="blackpill-connected"',
        "-DPROBE_CAPTURE_WORDS=4096",
        ...sources,
        "-T", ldPath,
        "-lgcc",
        "-o", elfPath,
    ], { encoding: "utf8" });
    assert.equal(res.status, 0, `arm-none-eabi-gcc failed:\n${res.stderr}`);
    return elfPath;
}

function solveBoundedFunction(read16, entryPc, range, timing, symbols, defaultLoopBound, stubAddr) {
    const readWithStub = (addr) => (addr === stubAddr ? 0x4770 : read16(addr));
    const loopBounds = {};
    const indirectTargets = {};
    let result;
    for (let pass = 0; pass < 8; pass++) {
        result = wcet.solveHybridFunctionWcet(readWithStub, entryPc, {
            range,
            dynamicEdges: [],
            measuredLoops: new Map(),
            calleeIsrs: new Map(),
            activeExc: 0,
            loopBounds,
            indirectTargets,
            timing,
            symbols,
            cache: new Map(),
            cfgByEntry: new Map(),
            maxInsns: 16384,
        });
        let changed = false;
        for (const u of result.unboundedLoops || []) {
            if (!(u.headerPc in loopBounds)) {
                loopBounds[u.headerPc] = defaultLoopBound;
                changed = true;
            }
        }
        for (const r of result.unresolvedReasons || []) {
            if (r.kind === "unresolved-indirect-call" && r.pc && !(r.pc in indirectTargets)) {
                indirectTargets[r.pc] = [stubAddr];
                changed = true;
            }
        }
        if (!changed) break;
    }
    return result;
}

test("RP2350A WCET/RTA calibration: default cortex-probe firmware (no modules) and all 16 HIL modules", async (t) => {
    const skipReason = hasToolchainAndWasm();
    if (skipReason) return t.skip(skipReason);

    const calibration = JSON.parse(fs.readFileSync(CALIBRATION_PATH, "utf8"));
    const rp2350Timing = wcet.getTimingModel("rp2350a");
    assert.equal(rp2350Timing.calibration, "silicon-calibrated");
    assert.equal(rp2350Timing.cacheMissPenalty, calibration.timingCalibration.xipFlash150MHz.cacheMissPenaltyPerWordCycles);
    assert.equal(rp2350Timing.mmioWaitStates, 2);

    // SRAM-resident execution on RP2350A (0-WS SRAM, silicon-calibrated APB/bus contention)
    const sramTiming = { ...rp2350Timing, cacheMode: "none", cacheMissPenalty: 0 };

    const workDir = fs.mkdtempSync(path.join(tmpdir(), "cortex-probe-rp2350-wcet-"));
    try {
        // 1. Default cortex-probe firmware (without any module)
        const elfPath = buildCoreFirmwareElf(workDir);
        const parsed = wcet.parseElf32(fs.readFileSync(elfPath));
        const readElf16 = (addr) => {
            for (const seg of parsed.segments) {
                if (addr >= seg.addr && addr + 2 <= seg.addr + seg.data.length) {
                    return seg.data.readUInt16LE(addr - seg.addr);
                }
            }
            return null;
        };
        const textEnd = Math.max(...parsed.segments.map((s) => s.addr + s.data.length));
        const elfStub = (textEnd + 3) & ~3;
        const elfRange = { start: 0x20000000, end: elfStub + 4 };

        const coreSpec = [
            { name: "probe_receive", silKey: "wire_receive_64b", stressKey: "receive", p2kKey: "receiveMaxCycles", priority: 1, periodUs: 500, loopCap: 128 },
            { name: "probe_dispatch", silKey: "dispatch_cmd_capabilities", stressKey: "dispatch", p2kKey: "dispatchMaxCycles", priority: 2, periodUs: 500, loopCap: 18 },
            { name: "probe_encode", silKey: "wire_encode_64b", stressKey: "encode", p2kKey: "encodeMaxCycles", priority: 3, periodUs: 500, loopCap: 80 },
            { name: "probe_crc32", silKey: "wire_crc32_256b", stressKey: "crc32", p2kKey: "crc32MaxCycles", priority: 4, periodUs: 500, loopCap: 256 },
        ];

        const defaultTasks = [];
        const stress = calibration.dualCoreStress150MHz;
        const p2k = calibration.periodic2kHzStress150MHz;
        assert.equal(p2k.deadlineMisses, 0, "Live 2 kHz stress test must have zero deadline misses");
        assert.ok(p2k.releaseJitterMaxNs < 100, "Live 2 kHz release jitter must be < 100 ns");
        for (const item of coreSpec) {
            const sym = parsed.symbols.find((s) => s.name === item.name);
            assert.ok(sym, `Missing symbol ${item.name}`);
            const solved = solveBoundedFunction(
                readElf16, sym.addr & ~1, elfRange, sramTiming, parsed.symbols, item.loopCap, elfStub,
            );
            const silCyc = calibration.defaultFirmwareSiliconCycles[item.silKey];
            const stressMax = Math.max(
                stress.motor.core0MaxCycles[item.stressKey],
                stress.mirror.core0MaxCycles[item.stressKey],
                p2k[item.p2kKey],
            );
            assert.ok(
                Number.isFinite(solved.wcetCycles),
                `${item.name} WCET must be finite (reasons: ${JSON.stringify(solved.unresolvedReasons)})`,
            );
            assert.ok(
                solved.wcetCycles >= silCyc && solved.wcetCycles >= stressMax,
                `${item.name} WCET underestimation: wcet=${solved.wcetCycles} < max(solo=${silCyc}, dualStress=${stressMax})`,
            );
            const periodCycles = item.periodUs * (CLOCK_HZ / 1_000_000);
            defaultTasks.push({
                id: item.name,
                priority: item.priority,
                wcetCycles: solved.wcetCycles,
                periodCycles,
                deadlineCycles: periodCycles,
            });
        }

        const defaultRta = wcet.computeResponseTimeAnalysis(defaultTasks);
        const defaultUtilPct = defaultRta.at(-1).utilizationPct;
        assert.ok(defaultRta.length === defaultTasks.length);
        for (const task of defaultRta) {
            assert.equal(task.schedulable, true, `Default task ${task.id} missed 2 kHz (500 us) deadline (${task.responseCycles} > ${task.deadlineCycles})`);
            assert.equal(task.rtaStatus, "verified", `Default task ${task.id} RTA not verified`);
            assert.ok(task.responseCycles <= task.deadlineCycles);
        }
        const core0MaxStressFull = Math.max(stress.motor.core0MaxCycles.fullCycle, stress.mirror.core0MaxCycles.fullCycle, p2k.respMaxCycles);
        assert.ok(defaultRta.at(-1).responseCycles >= core0MaxStressFull, "Core 0 RTA must bound live dual-core 2 kHz response");
        assert.ok(defaultUtilPct < 80, `2 kHz Core 0 utilization >= 80%: ${defaultUtilPct}%`);

        // 2. All 16 HIL modules: build, replay in cortex-emu WASM, verify silicon-calibrated WCET, and run RTA
        const exampleNames = fs.readdirSync(EXAMPLES_DIR)
            .filter((f) => f.endsWith(".json"))
            .map((f) => f.replace(/\.json$/, ""))
            .sort();
        assert.equal(exampleNames.length, 16, "Expected all 16 example HIL modules");

        const wasm = fs.readFileSync(WASM_PATH);
        const moduleTasks = [];
        // Tight per-loop upper bounds for multi-loop modules (e.g. controller/mirror inner channel loops)
        const loopCapByModule = { controller: 8, mirror: 8, edges: 16, registers: 16, uart: 16 };

        for (let idx = 0; idx < exampleNames.length; idx++) {
            const name = exampleNames[idx];
            const configPath = path.join(EXAMPLES_DIR, `${name}.json`);
            const outPath = path.join(workDir, `${name}.bin`);
            buildModule(configPath, outPath, MODULE_LOAD_ADDR);

            const image = fs.readFileSync(outPath);
            const schema = parseMacroV3(image);
            const header = image.readUInt32LE(60);
            const code = image.subarray(header, header + schema.codeBytes);
            const base = schema.loadAddress;
            const stubAddr = (base + code.length + 3) & ~3;
            const readMod16 = (addr) =>
                addr >= base && addr + 2 <= base + code.length ? code.readUInt16LE(addr - base) : null;

            const loopCap = loopCapByModule[name] ?? 32;
            const solved = solveBoundedFunction(
                readMod16, base, { start: base, end: stubAddr + 4 }, sramTiming, [], loopCap, stubAddr,
            );
            const sil = calibration.modulesSiliconCycles[name];
            assert.ok(sil, `Missing silicon calibration record for module ${name}`);
            assert.ok(Number.isFinite(solved.wcetCycles), `Module ${name} WCET must be finite`);
            const dualModMax = stress[name]?.core1MaxCycles?.moduleStep ?? 0;
            assert.ok(
                solved.wcetCycles >= sil.maxStepCycles && solved.wcetCycles >= dualModMax,
                `Module ${name} WCET underestimation: wcet=${solved.wcetCycles} < max(solo=${sil.maxStepCycles}, dualStress=${dualModMax})`,
            );

            // Replay 4 ticks in cortex-emu WASM to verify zero faults and deterministic execution
            const inputMask = schema.endpointDirections.reduce(
                (mask, dir, i) => mask | (dir === "input" ? 1 << i : 0),
                0,
            );
            const trace = Array.from({ length: 4 }, (_, step) => ({ inputs: step & 1 ? inputMask : 0 }));
            const parameters = Object.fromEntries(schema.parameters.map((p) => [p.name, p.default ?? p.min ?? 0]));
            const replay = await replayModule({
                wasm,
                image,
                periodUs: schema.minPeriodUs || 1000,
                parameters,
                trace,
            });
            assert.equal(replay.frames.length, 4, `Module ${name} replay did not complete 4 ticks`);

            // Individual Core 1 RTA: core_worker_wakeup + this module at tightened Core 1 period
            // (50 us / 20 kHz for fast modules, 1 ms / 1 kHz for heavy multi-loop modules).
            const singlePeriodUs = solved.wcetCycles > 10_000 ? 1000 : 50;
            const periodCycles = singlePeriodUs * (CLOCK_HZ / 1_000_000);
            const core1SingleRta = wcet.computeResponseTimeAnalysis([
                { id: "core_worker_wakeup", priority: 1, wcetCycles: 306, periodCycles, deadlineCycles: periodCycles },
                { id: `module:${name}`, priority: 2, wcetCycles: solved.wcetCycles, periodCycles, deadlineCycles: periodCycles },
            ]);
            for (const task of core1SingleRta) {
                assert.equal(
                    task.schedulable,
                    true,
                    `Core 1 core_worker + module:${name} failed RTA on ${task.id} (wcet=${solved.wcetCycles}, resp=${task.responseCycles}, deadline=${task.deadlineCycles})`,
                );
            }

            // Tightened Core 1 partitioned multi-rate schedule (all 16 modules concurrent):
            // 200 us (5 kHz) for fast modules, 4 ms (250 Hz) for heavy multi-loop modules.
            const core1PeriodUs = solved.wcetCycles > 10_000 ? 4000 : 200;
            moduleTasks.push({
                id: `module:${name}`,
                priority: core1PeriodUs === 200 ? idx + 2 : 20 + idx,
                wcetCycles: solved.wcetCycles,
                periodCycles: core1PeriodUs * (CLOCK_HZ / 1_000_000),
                deadlineCycles: core1PeriodUs * (CLOCK_HZ / 1_000_000),
            });
        }

        // 3. Partitioned Core 1 RTA at tightened 200 us (5 kHz) fast-module / 4 ms heavy-module periods
        const core1Tasks = [
            {
                id: "core_worker_wakeup",
                priority: 1,
                wcetCycles: 306,
                periodCycles: 200 * (CLOCK_HZ / 1_000_000),
                deadlineCycles: 200 * (CLOCK_HZ / 1_000_000),
            },
            ...moduleTasks,
        ];
        const core1Rta = wcet.computeResponseTimeAnalysis(core1Tasks);
        const core1UtilPct = core1Rta.at(-1).utilizationPct;
        assert.equal(core1Rta.length, 17);
        for (const task of core1Rta) {
            assert.equal(
                task.schedulable,
                true,
                `Core 1 task ${task.id} missed tightened deadline (resp=${task.responseCycles}, deadline=${task.deadlineCycles}, util=${core1UtilPct.toFixed(1)}%)`,
            );
            assert.equal(task.rtaStatus, "verified");
            assert.ok(task.responseCycles <= task.deadlineCycles);
        }
        assert.ok(core1UtilPct < 100, `Core 1 tightened utilization >= 100%: ${core1UtilPct.toFixed(1)}%`);
    } finally {
        fs.rmSync(workDir, { recursive: true, force: true });
    }
});
