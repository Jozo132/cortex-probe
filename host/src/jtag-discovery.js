import assert from "node:assert/strict";
import { createHash } from "node:crypto";

export const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const bit = (bytes, index) => (bytes[index >> 3] >>> (index & 7)) & 1;

export function packBits(bits) {
    const bytes = Buffer.alloc(Math.ceil(bits.length / 8));
    for (const [index, value] of bits.entries()) bytes[index >> 3] |= (value & 1) << (index & 7);
    return bytes;
}

function pattern(seed, count, trailingOnes) {
    let state = seed >>> 0;
    return packBits(Array.from({ length: count }, (_, index) => {
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        return index >= count - trailingOnes ? 1 : state & 1;
    }));
}

export function findDelays(trials, bound) {
    assert.ok(trials.length >= 2 && new Set(trials.map(trial => trial.inputHex)).size === trials.length,
        "Independent input patterns are required");
    const streams = trials.map(({ inputHex, captureHex, bits }) => {
        const input = Buffer.from(inputHex, "hex"), capture = Buffer.from(captureHex, "hex");
        assert.ok(bits - bound >= 64 && input.length === Math.ceil(bits / 8) && capture.length === input.length,
            "Incomplete shift trial");
        return { input, capture, bits };
    });
    return Array.from({ length: bound }, (_, index) => index + 1).filter(delay => streams.every(({ input, capture, bits }) => {
        for (let index = delay; index < bits; index++) {
            if (bit(input, index - delay) !== bit(capture, index)) return false;
        }
        return true;
    }));
}

export async function measureShift(jtag, { bound, register = "DR", prepare, save = async () => {}, trailingOnes = 0 }) {
    assert.ok(Number.isInteger(bound) && bound >= 1 && bound <= 4096, "Shift bound must be 1-4096 bits");
    const trials = [];
    const bits = bound + Math.max(128, trailingOnes + 64);
    for (const seed of [0x1d82a8b7, 0x8cdf5271]) {
        await prepare?.();
        const input = pattern(seed, bits, trailingOnes);
        const capture = await jtag.scan(register, input, bits);
        const trial = { seed, bits, inputHex: input.toString("hex"), captureHex: capture.toString("hex"), sha256: sha256(capture) };
        await save(trial);
        trials.push(trial);
    }
    const candidates = findDelays(trials, bound);
    return { bound, candidates, measuredBits: candidates.length === 1 ? candidates[0] : null, trials };
}

export function decodeResetChain(measurement) {
    const { measuredBits, trials } = measurement;
    if (measuredBits === null) return { status: "ambiguous", taps: [], reason: "No unique shift delay within bound" };
    const captures = trials.map(trial => Buffer.from(trial.captureHex, "hex"));
    const first = captures[0], taps = [];
    for (let offset = 0; offset < measuredBits; offset++) {
        if (captures.some(capture => bit(capture, offset) !== bit(first, offset))) {
            return { status: "ambiguous", taps: [], reason: "Reset-selected register contents vary" };
        }
    }
    for (let offset = 0; offset < measuredBits;) {
        if (!bit(first, offset)) {
            taps.push({ index: taps.length, offset, resetBits: 1, idCode: null, basis: "IEEE 1149.1 reset BYPASS interpretation" });
            offset++;
        } else {
            if (offset + 32 > measuredBits) return { status: "ambiguous", taps, reason: "Truncated IDCODE at end of reset path" };
            let idCode = 0;
            for (let index = 0; index < 32; index++) idCode |= bit(first, offset + index) << index;
            const manufacturer = (idCode >>> 1) & 0x7ff;
            if (manufacturer === 0 || manufacturer === 0x7ff) return { status: "ambiguous", taps, reason: "Invalid IDCODE manufacturer field" };
            taps.push({ index: taps.length, offset, resetBits: 32, idCode: `0x${(idCode >>> 0).toString(16).padStart(8, "0")}`,
                basis: "Repeatable reset capture with IEEE 1149.1 IDCODE framing" });
            offset += 32;
        }
    }
    return { status: "enumerated", taps };
}

export function matchDescriptions(chain, descriptions) {
    if (chain.status !== "enumerated") return [];
    return descriptions.filter(({ tdoFirst }) => tdoFirst.length === chain.taps.length && tdoFirst.every((tap, index) => {
        const observed = chain.taps[index].idCode;
        if (observed === null || tap.idCode === null) return observed === tap.idCode;
        const mask = Number(tap.idMask ?? 0xffffffff);
        return ((Number(observed) ^ Number(tap.idCode)) & mask) === 0;
    }));
}

function verifyLayout(chain, source) {
    assert.ok(typeof source.reference === "string" && source.reference.trim(), "Documented layout reference is required");
    assert.deepEqual(matchDescriptions(chain, [source]), [source], "Layout source does not match the discovered chain");
    assert.ok(source.tdoFirst.every(tap => /^0x[0-9a-f]{8}$/i.test(tap.idCode) &&
        (tap.idMask === undefined || (/^0x[0-9a-f]{8}$/i.test(tap.idMask) &&
            (Number(tap.idMask) & 0x0fffffff) === 0x0fffffff)) &&
        Number.isInteger(tap.irBits) && tap.irBits >= 2 && tap.irBits <= 32), "Incomplete documented TAP identity or IR layout");
}

export function inferIrSplits(ir, tapCount) {
    const captures = ir.trials.map(trial => Buffer.from(trial.captureHex, "hex"));
    const possibleStarts = Array.from({ length: ir.measuredBits - 1 }, (_, index) => index)
        .filter(index => captures.every(capture => bit(capture, index) === 1 && bit(capture, index + 1) === 0));
    const candidates = [];
    let remaining = 8192, truncated = false;
    function partition(offset, widths) {
        if (--remaining < 0 || candidates.length >= 64) { truncated = true; return; }
        if (widths.length === tapCount - 1) {
            if (possibleStarts.includes(offset) && ir.measuredBits - offset >= 2)
                candidates.push([...widths, ir.measuredBits - offset]);
        } else if (possibleStarts.includes(offset)) {
            for (const next of possibleStarts) {
                if (next < offset + 2) continue;
                if (next > ir.measuredBits - 2 * (tapCount - widths.length - 1)) break;
                partition(next, [...widths, next - offset]);
                if (truncated) break;
            }
        }
    }
    partition(0, []);
    return { candidates, truncated };
}

export async function exploreLayout(jtag, chain, source, save) {
    verifyLayout(chain, source);
    const irBits = source.tdoFirst.reduce((total, tap) => total + tap.irBits, 0);
    const ir = await measureShift(jtag, { bound: irBits, register: "IR", trailingOnes: irBits,
        prepare: () => jtag.reset(), save: trial => save("ir", trial) });
    assert.equal(ir.measuredBits, irBits, "Measured IR path disagrees with documented layout");
    const bypass = await measureShift(jtag, { bound: source.tdoFirst.length, save: trial => save("bypass", trial) });
    assert.equal(bypass.measuredBits, source.tdoFirst.length, "All-BYPASS path disagrees with documented TAP count");
    return { source, ir, bypass, irSplits: inferIrSplits(ir, bypass.measuredBits) };
}

export async function exploreSample(jtag, chain, source, save) {
    verifyLayout(chain, source);
    assert.equal(source.behavior, "sample-preload-no-pad-drive", "A documented no-drive SAMPLE source is required");
    assert.ok(Number.isInteger(source.sampleTap) && source.sampleTap >= 0 && source.sampleTap < source.tdoFirst.length,
        "Invalid SAMPLE TAP index");
    const sampleBits = source.tdoFirst[source.sampleTap].irBits;
    assert.ok(Number.isInteger(source.sampleOpcode) && source.sampleOpcode > 0 && source.sampleOpcode < 2 ** sampleBits - 1,
        "SAMPLE opcode must be distinct from all-zero and BYPASS");
    const { ir, bypass, irSplits } = await exploreLayout(jtag, chain, source, save);
    const irBits = ir.measuredBits;
    const instruction = packBits(source.tdoFirst.flatMap((tap, index) => Array.from({ length: tap.irBits }, (_, bitIndex) =>
        index === source.sampleTap ? (source.sampleOpcode >>> bitIndex) & 1 : 1)));
    const data = await measureShift(jtag, { bound: source.maxDataBits ?? 1024,
        prepare: () => jtag.scan("IR", instruction, irBits), save: trial => save("sample", trial) });
    const bypassBits = bypass.measuredBits - 1;
    assert.ok(data.measuredBits === null || data.measuredBits > bypassBits, "SAMPLE path is shorter than its BYPASS prefix/suffix");
    return { source, ir, bypass, irSplits, data, bypassBits, leadingBypassBits: source.sampleTap,
        boundaryBits: data.measuredBits === null ? null : data.measuredBits - bypassBits };
}