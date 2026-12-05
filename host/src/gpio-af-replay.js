import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { stm32f103c8 } from "./firmware-profile.js";
import { GAF_OP } from "./gpio-af-generator.js";

const MAILBOX_ADDR = 0x20003000;
const CASES_ADDR   = 0x20003040;
const RESULTS_ADDR = 0x20003840;
const AGENT_LOAD   = 0x20000400;
const GAF_MAGIC    = 0x47414631;

const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

function hilToPortA(mask) { return mask & 0x07ff; }
function hilToPortB(mask) { return ((mask >>> 5) & 0x03c0) | ((mask >>> 15) & 1); }

export async function createEmuSession(wasmPath = new URL("../../tools/cortex-emu/wasm/dist/cortex_emu.wasm", import.meta.url)) {
    const wasm = await readFile(wasmPath);
    const { instance: { exports: emu } } = await WebAssembly.instantiate(wasm, { env: { cortex_emu_custom_v1: () => 0 } });
    emu.initialize();
    return { emu, wasmSha256: sha256(wasm) };
}

function writeBuffer(emu, handle, address, bytes) {
    const padded = Buffer.alloc((bytes.length + 3) & ~3);
    bytes.copy(padded);
    for (let offset = 0; offset < padded.length; offset += 4) {
        emu.cortex_emu_write32(handle, address + offset, padded.readUInt32LE(offset));
    }
}

function writeCase(emu, handle, index, c) {
    const base = CASES_ADDR + index * 32;
    const words = [c.op, c.route, c.p0, c.p1, c.p2, c.p3, c.expectMask, c.seed];
    for (let i = 0; i < 8; ++i) emu.cortex_emu_write32(handle, base + i * 4, words[i] >>> 0);
}

function readResult(emu, handle, index) {
    const base = RESULTS_ADDR + index * 32;
    return {
        status: emu.cortex_emu_read32(handle, base + 0) >>> 0,
        flags: emu.cortex_emu_read32(handle, base + 4) >>> 0,
        val0: emu.cortex_emu_read32(handle, base + 8) >>> 0,
        val1: emu.cortex_emu_read32(handle, base + 12) >>> 0,
        val2: emu.cortex_emu_read32(handle, base + 16) >>> 0,
        val3: emu.cortex_emu_read32(handle, base + 20) >>> 0,
        dwtCycles: emu.cortex_emu_read32(handle, base + 24) >>> 0,
        checksum: emu.cortex_emu_read32(handle, base + 28) >>> 0
    };
}

export function runCaseInEmu(emu, binary, c, { lockedMode = null, clockSnapshot = null, handle: sharedHandle = null } = {}) {
    const handle = sharedHandle ?? emu.cortex_emu_create();
    assert.ok(handle);
    try {
        assert.ok(stm32f103c8.configure(emu, handle));
        const sp = binary.readUInt32LE(0);
        const entry = binary.readUInt32LE(4);
        emu.cortex_emu_load_flash(handle, 0, sp);
        emu.cortex_emu_load_flash(handle, 4, entry);
        emu.cortex_emu_reset(handle);
        emu.cortex_emu_set_gpio_input(handle, 0, 0);
        emu.cortex_emu_set_gpio_input(handle, 1, 0);
        if (clockSnapshot) stm32f103c8.restoreObservedClock(emu, handle, clockSnapshot);
        writeBuffer(emu, handle, AGENT_LOAD, binary);
        emu.cortex_emu_write32(handle, 0xe000ed08, AGENT_LOAD);

        /* Pre-lock inputs if phase requires locked digital/analog mode */
        const casesToRun = [];
        if (lockedMode === "digital") {
            casesToRun.push({ op: GAF_OP.GPIO_LOCK, route: 0xffff, p0: 1, p1: 0, p2: 0, p3: 0, expectMask: 0xffff, seed: 0 });
        } else if (lockedMode === "analog") {
            casesToRun.push({ op: GAF_OP.GPIO_LOCK, route: 0xffff, p0: 2, p1: 0, p2: 0, p3: 0, expectMask: 0xffff, seed: 0 });
        }
        casesToRun.push(c);

        /* Clear mailbox, boot agent until ready magic, then stage batch */
        for (let off = 0; off < 64; off += 4) emu.cortex_emu_write32(handle, MAILBOX_ADDR + off, 0);
        emu.cortex_emu_run(handle, 400);
        assert.equal(emu.cortex_emu_read32(handle, MAILBOX_ADDR) >>> 0, GAF_MAGIC, "Agent did not boot in emulator");
        for (let i = 0; i < casesToRun.length; ++i) writeCase(emu, handle, i, casesToRun[i]);
        emu.cortex_emu_write32(handle, MAILBOX_ADDR + 20, casesToRun.length);
        emu.cortex_emu_write32(handle, MAILBOX_ADDR + 24, 1); /* batch_flags bit 0 = exit via bkpt after 1 batch */
        emu.cortex_emu_write32(handle, MAILBOX_ADDR + 8, 1);  /* sequence = 1 */

        /* If probeDrive is present, step in chunks aligned to dwellUs and inject GPIO/ADC inputs! */
        const drive = c.probeDrive;
        const maxCycles = 250000;
        let total = 0;
        if (drive) {
            const dwellCycles = Math.max(8, drive.dwellUs * 8);
            /* Initial boot + lock + case setup ~ 1000 cycles before stimulus starts */
            const warmup = 1200;
            total += emu.cortex_emu_run(handle, warmup);
            for (const val of drive.values) {
                const v = val & drive.mask;
                emu.cortex_emu_set_gpio_input(handle, 0, hilToPortA(v));
                emu.cortex_emu_set_gpio_input(handle, 1, hilToPortB(v));
                if (c.op === GAF_OP.ADC_SCAN_DMA && c.meta?.channels) {
                    for (const ch of c.meta.channels) {
                        const hilBit = ch === 8 ? 15 : ch;
                        emu.cortex_emu_set_adc_channel_value(handle, ch, (v & (1 << hilBit)) ? 4095 : 0);
                    }
                }
                const step = emu.cortex_emu_run(handle, dwellCycles);
                total += step;
                if ((emu.cortex_emu_read32(handle, MAILBOX_ADDR + 12) >>> 0) === 1) break;
            }
            if ((emu.cortex_emu_read32(handle, MAILBOX_ADDR + 12) >>> 0) !== 1 && total < maxCycles) {
                total += emu.cortex_emu_run(handle, maxCycles - total);
            }
        } else {
            total = emu.cortex_emu_run(handle, maxCycles);
        }

        const magic = emu.cortex_emu_read32(handle, MAILBOX_ADDR) >>> 0;
        const ack = emu.cortex_emu_read32(handle, MAILBOX_ADDR + 12) >>> 0;
        const completed = magic === GAF_MAGIC && ack === 1;
        const result = completed ? readResult(emu, handle, casesToRun.length - 1) : null;
        return { completed, totalCycles: total, result };
    } finally {
        if (!sharedHandle) emu.cortex_emu_destroy(handle);
    }
}

export function compareCase(physicalCase, emuRun) {
    const phys = physicalCase.target;
    if (!phys) return { outcome: "inconclusive", reason: "No physical target observation" };
    if (!emuRun.completed || !emuRun.result) {
        return { outcome: "mismatch", classification: "emulator", reason: "Emulator did not complete batch within cycle budget" };
    }
    const mod = emuRun.result;
    const diffs = [];
    if (phys.status !== mod.status) diffs.push({ field: "status", physical: phys.status, emulator: mod.status });

    switch (physicalCase.op) {
        case GAF_OP.GPIO_MODE: {
            /* Compare IDR (val0), CRL/CRH nibble (val1), and ODR (val2).
             * For released open-drain (CNF=01, MODE>0, ODR=1) without external pull-up,
             * the pad is Hi-Z floating so val0 depends on external bus-hold; still check val1 and val2 strictly. */
            const odReleased = ((physicalCase.p0 & 0xc) === 0x4) && ((physicalCase.p0 & 0x3) !== 0) &&
                ((physicalCase.p1 & physicalCase.route) === physicalCase.route);
            for (const f of (odReleased ? ["val1", "val2"] : ["val0", "val1", "val2"])) {
                if (phys[f] !== mod[f]) diffs.push({ field: f, physical: phys[f], emulator: mod[f] });
            }
            break;
        }
        case GAF_OP.GPIO_LOCK: {
            for (const f of ["flags", "val0", "val1", "val2", "val3"]) {
                if (phys[f] !== mod[f]) diffs.push({ field: f, physical: phys[f], emulator: mod[f] });
            }
            break;
        }
        case GAF_OP.EXTI_ROUTE: {
            if (phys.val1 !== mod.val1) diffs.push({ field: "pr_seen", physical: phys.val1, emulator: mod.val1 });
            if (phys.val2 !== mod.val2) diffs.push({ field: "pr_after_clear", physical: phys.val2, emulator: mod.val2 });
            const exp = physicalCase.meta?.expectEdges;
            if (exp !== undefined) {
                if (exp === 0) {
                    if (phys.val0 !== 0 || mod.val0 !== 0) diffs.push({ field: "edge_count", physical: phys.val0, emulator: mod.val0 });
                } else if (phys.val0 < exp || mod.val0 < exp) {
                    diffs.push({ field: "edge_count", physical: phys.val0, emulator: mod.val0 });
                }
            }
            break;
        }
        case GAF_OP.TIM_OC: {
            /* Compare CCR readback (val3), BDTR.MOE bit (val1 & 0x8000), and BIF if BKIN test */
            if (phys.val3 !== mod.val3) diffs.push({ field: "ccr_readback", physical: phys.val3, emulator: mod.val3 });
            if (physicalCase.meta?.expectMoeCleared) {
                if ((phys.val1 & 0x8000) !== (mod.val1 & 0x8000)) {
                    diffs.push({ field: "bdtr_moe", physical: phys.val1 & 0x8000, emulator: mod.val1 & 0x8000 });
                }
                if ((phys.flags & 0x80) !== (mod.flags & 0x80)) {
                    diffs.push({ field: "sr_bif", physical: phys.flags & 0x80, emulator: mod.flags & 0x80 });
                }
            }
            break;
        }
        case GAF_OP.TIM_IC_ETR: {
            if ((phys.val0 > 0) !== (mod.val0 > 0)) {
                diffs.push({ field: "capture_or_etr_count", physical: phys.val0, emulator: mod.val0 });
            }
            break;
        }
        case GAF_OP.USART_TX_CK: {
            if (phys.val0 !== mod.val0) diffs.push({ field: "tx_done", physical: phys.val0, emulator: mod.val0 });
            break;
        }
        case GAF_OP.USART_RX_RTS: {
            if (phys.val1 !== mod.val1) diffs.push({ field: "rx_got", physical: phys.val1, emulator: mod.val1 });
            if (phys.val0 !== mod.val0) diffs.push({ field: "rx_word", physical: phys.val0, emulator: mod.val0 });
            break;
        }
        case GAF_OP.SPI1_XFER: {
            if (phys.val1 !== mod.val1) diffs.push({ field: "spi_got", physical: phys.val1, emulator: mod.val1 });
            if (physicalCase.route & 1) {
                if (phys.val0 !== mod.val0) diffs.push({ field: "spi_rx", physical: phys.val0, emulator: mod.val0 });
            }
            break;
        }
        case GAF_OP.I2C1_PROBE: {
            if (phys.status === 4) {
                return { outcome: "inconclusive", reason: "Physical I2C bus idled low (no external pull-up resistor on Profile A)" };
            }
            if (phys.val0 !== mod.val0) diffs.push({ field: "idr_idle", physical: phys.val0, emulator: mod.val0 });
            break;
        }
        case GAF_OP.ADC_SCAN_DMA: {
            if ((phys.flags & 0xff) !== (mod.flags & 0xff)) {
                diffs.push({ field: "dma_isr", physical: phys.flags & 0xff, emulator: mod.flags & 0xff });
            }
            /* Check endpoint thresholding (high > 3583, low < 512) rather than exact analog noise */
            const count = physicalCase.route & 0xf;
            const extract = r => [r.val0 & 0xffff, r.val0 >>> 16, r.val1 & 0xffff, r.val1 >>> 16,
                r.val2 & 0xffff, r.val2 >>> 16, r.val3 & 0xffff, r.val3 >>> 16].slice(0, count);
            const pCodes = extract(phys), mCodes = extract(mod);
            for (let i = 0; i < count; ++i) {
                const pHi = pCodes[i] > 3583 ? 1 : pCodes[i] < 512 ? 0 : -1;
                const mHi = mCodes[i] > 3583 ? 1 : mCodes[i] < 512 ? 0 : -1;
                if (pHi !== mHi) diffs.push({ field: `adc_ch[${i}]_endpoint`, physical: pCodes[i], emulator: mCodes[i] });
            }
            break;
        }
        case GAF_OP.RCC_MCO: {
            if (phys.flags !== mod.flags) diffs.push({ field: "mco_cfgr", physical: phys.flags, emulator: mod.flags });
            break;
        }
    }

    if (diffs.length) {
        return { outcome: "mismatch", classification: "emulator", differences: diffs };
    }
    const timingDeltaCycles = Math.abs((phys.dwtCycles ?? 0) - (mod.dwtCycles ?? 0));
    return {
        outcome: "match",
        timing: { physicalDwtCycles: phys.dwtCycles, emulatorDwtCycles: mod.dwtCycles, deltaCycles: timingDeltaCycles }
    };
}
