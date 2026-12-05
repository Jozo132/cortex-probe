import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { stm32f103c8 } from "./firmware-profile.js";

export const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

export const MAILBOX_ADDR = 0x20003000;
export const CODE_ADDR    = 0x20000400;
export const DSF_MAGIC    = 0x44534631; /* "DSF1" */
export const DST_MAGIC    = 0x44535431; /* "DST1" */

/* Calibrated on training fixture sram-dma-fixed-20261205.json (lengths 1..256 words):
 * max residual across all 8 training cases was 26 cycles (N=2x2) and 0.72% at N>=127. */
export function dmaTimingMargin(predictedCycles) {
    return Math.max(26, Math.ceil(predictedCycles * 0.02));
}

export function classifyDeadlineVerdict(predictedCycles, deadlineCycles, dataOk) {
    if (!dataOk) return { verdict: "fail", confident: true, interval: [predictedCycles, predictedCycles] };
    const margin = dmaTimingMargin(predictedCycles);
    const low = Math.max(0, predictedCycles - margin);
    const high = predictedCycles + margin;
    if (deadlineCycles >= low && deadlineCycles <= high) {
        return { verdict: "uncertain", confident: false, interval: [low, high], margin };
    }
    return {
        verdict: predictedCycles <= deadlineCycles ? "pass" : "fail",
        confident: true,
        interval: [low, high],
        margin
    };
}

export function makeUart8N1Stimulus(channel, byte, dwellUs = 52) {
    const mask = 1 << channel;
    const bits = [1, 1, 1, 0, ...Array.from({ length: 8 }, (_, b) => (byte >>> b) & 1), 1, 1];
    return { mask, dwellUs, values: bits.map(b => b ? mask : 0), byte };
}

function hilToPortA(mask) { return mask & 0x07ff; }
function hilToPortB(mask) { return ((mask >>> 5) & 0x03c0) | ((mask >>> 15) & 1); }

function writeBuffer(emu, handle, address, bytes) {
    const padded = Buffer.alloc((bytes.length + 3) & ~3);
    bytes.copy(padded);
    for (let off = 0; off < padded.length; off += 4) {
        emu.cortex_emu_write32(handle, address + off, padded.readUInt32LE(off));
    }
}

export function runStandaloneInEmu(emu, binary, { magic, stimulus = null, maxCycles = 250000 } = {}) {
    const handle = emu.cortex_emu_create();
    assert.ok(handle);
    try {
        assert.ok(stm32f103c8.configure(emu, handle));
        emu.cortex_emu_load_flash(handle, 0, binary.readUInt32LE(0));
        emu.cortex_emu_load_flash(handle, 4, binary.readUInt32LE(4));
        emu.cortex_emu_reset(handle);
        emu.cortex_emu_set_gpio_input(handle, 0, stimulus ? hilToPortA(stimulus.mask) : 0);
        emu.cortex_emu_set_gpio_input(handle, 1, stimulus ? hilToPortB(stimulus.mask) : 0);
        writeBuffer(emu, handle, CODE_ADDR, binary);
        for (let off = 0; off < 64; off += 4) emu.cortex_emu_write32(handle, MAILBOX_ADDR + off, 0);
        emu.cortex_emu_write32(handle, 0xe000ed08, CODE_ADDR);

        let total = 0;
        if (stimulus) {
            total += emu.cortex_emu_run(handle, 500);
            const dwellCycles = Math.max(8, stimulus.dwellUs * 8);
            for (const val of stimulus.values) {
                const v = val & stimulus.mask;
                emu.cortex_emu_set_gpio_input(handle, 0, hilToPortA(v));
                emu.cortex_emu_set_gpio_input(handle, 1, hilToPortB(v));
                total += emu.cortex_emu_run(handle, dwellCycles);
                if ((emu.cortex_emu_read32(handle, MAILBOX_ADDR) >>> 0) === magic) break;
            }
            if ((emu.cortex_emu_read32(handle, MAILBOX_ADDR) >>> 0) !== magic && total < maxCycles) {
                total += emu.cortex_emu_run(handle, maxCycles - total);
            }
        } else {
            total = emu.cortex_emu_run(handle, maxCycles);
        }

        const words = Array.from({ length: 12 }, (_, i) => emu.cortex_emu_read32(handle, MAILBOX_ADDR + i * 4) >>> 0);
        return { completed: words[0] === magic, totalCycles: total, words };
    } finally {
        emu.cortex_emu_destroy(handle);
    }
}

export function decodeUsartMailbox(words) {
    assert.equal(words[0], DSF_MAGIC, "Missing USART scenario completion magic");
    return {
        verdict: words[2] ? "pass" : "fail",
        rxGot: words[3],
        rxByte: words[4],
        usartSr: words[5],
        waitCycles: words[6],
        remapBit: words[7]
    };
}

export function decodeDmaMailbox(words) {
    assert.equal(words[0], DST_MAGIC, "Missing DMA scenario completion magic");
    return {
        verdict: words[1] ? "pass" : "fail",
        dataOk: Boolean(words[2]),
        deadlineMet: Boolean(words[3]),
        elapsedCycles: words[4],
        dwtOverhead: words[5],
        deadlineCycles: words[6],
        widthBits: words[7],
        transferCount: words[8],
        dmaIsr: words[9],
        actualHash: words[10],
        expectHash: words[11]
    };
}

export function scorePrediction(prediction, observed) {
    const rows = [];
    for (const scenario of ["usart1-remap-rx", "dma-deadline-width"]) {
        for (const variant of ["baseline", "candidate"]) {
            const pred = prediction.scenarios[scenario][variant];
            const obs = observed.scenarios[scenario][variant];
            const verdictMatch = pred.verdict === "uncertain"
                ? null
                : pred.verdict === obs.verdict;
            let timingErrorCycles = null, withinInterval = null;
            if (scenario === "dma-deadline-width") {
                timingErrorCycles = pred.decoded.elapsedCycles - obs.decoded.elapsedCycles;
                const [lo, hi] = pred.timingInterval;
                withinInterval = obs.decoded.elapsedCycles >= lo && obs.decoded.elapsedCycles <= hi;
            }
            rows.push({
                scenario, variant,
                predictedVerdict: pred.verdict,
                observedVerdict: obs.verdict,
                verdictMatch,
                predictedCycles: pred.decoded.elapsedCycles ?? null,
                observedCycles: obs.decoded.elapsedCycles ?? null,
                timingInterval: pred.timingInterval ?? null,
                timingErrorCycles,
                withinInterval
            });
        }
    }
    const allMatched = rows.every(r => r.verdictMatch === true && (r.withinInterval === null || r.withinInterval === true));
    return { allMatched, rows };
}

export async function loadWasm(wasmUrl = new URL("../../tools/cortex-emu/wasm/dist/cortex_emu.wasm", import.meta.url)) {
    const wasm = await readFile(wasmUrl);
    const { instance: { exports: emu } } = await WebAssembly.instantiate(wasm, { env: { cortex_emu_custom_v1: () => 0 } });
    emu.initialize();
    return { emu, wasmSha256: sha256(wasm) };
}
