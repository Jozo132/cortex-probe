import assert from "node:assert/strict";
import test from "node:test";
import { decodeResetChain, exploreSample, findDelays, inferIrSplits, matchDescriptions, measureShift, packBits } from "../src/jtag-discovery.js";

function shiftingChain(prefix) {
    return { async scan(register, input, count) {
        assert.equal(register, "DR");
        return packBits(Array.from({ length: count }, (_, index) => {
            const source = index - prefix.length;
            return source < 0 ? prefix[index] : (input[source >> 3] >>> (source & 7)) & 1;
        }));
    } };
}

const idBits = id => Array.from({ length: 32 }, (_, index) => (id >>> index) & 1);

test("Capture-IR can constrain a split without uniquely measuring per-TAP lengths", () => {
    const trial = { captureHex: "1500" };
    assert.deepEqual(inferIrSplits({ measuredBits: 9, trials: [trial, trial] }, 2),
        { candidates: [[2, 7], [4, 5]], truncated: false });
});

test("blind discovery recovers a mixed IDCODE and BYPASS path in TDO-first order", async () => {
    const trials = [];
    const result = await measureShift(shiftingChain([...idBits(0x3ba00477), 0, ...idBits(0x16410041)]),
        { bound: 96, save: async trial => trials.push(trial) });
    assert.deepEqual(result.candidates, [65]);
    assert.deepEqual(trials, result.trials);
    const chain = decodeResetChain(result);
    assert.deepEqual(chain.taps.map(tap => tap.idCode), ["0x3ba00477", null, "0x16410041"]);
    const first = { name: "likely", tdoFirst: [{ idCode: "0x3ba00477" }, { idCode: null }, { idCode: "0x06410041", idMask: "0x0fffffff" }] };
    assert.deepEqual(matchDescriptions(chain, [first, { ...first, name: "also possible" }]).map(match => match.name),
        ["likely", "also possible"]);
});

test("does not assign a chain when the path is out of bound or reset bits change", async () => {
    const outside = await measureShift(shiftingChain(idBits(0x16410041)), { bound: 31 });
    assert.deepEqual(outside.candidates, []);
    assert.equal(decodeResetChain(outside).status, "ambiguous");
    const result = await measureShift(shiftingChain(idBits(0x16410041)), { bound: 40 });
    result.trials[1].captureHex = `40${result.trials[1].captureHex.slice(2)}`;
    assert.deepEqual(findDelays(result.trials, 40), [32]);
    assert.equal(decodeResetChain(result).status, "ambiguous");
});

test("trusted SAMPLE measures total IR, confirms all-BYPASS, then subtracts the other TAP", async () => {
    const chain = { status: "enumerated", taps: [{ idCode: "0x3ba00477" }, { idCode: "0x16410041" }] };
    const source = { reference: "Synthetic fixture", behavior: "sample-preload-no-pad-drive", sampleTap: 1,
        sampleOpcode: 3, maxDataBits: 64, tdoFirst: [{ idCode: "0x3ba00477", irBits: 4 }, { idCode: "0x16410041", irBits: 5 }] };
    let instruction;
    const recorded = [];
    const jtag = { async reset() { instruction = null; }, async scan(register, input, count) {
        if (register === "IR") {
            instruction = count === 9 ? input.readUInt16LE() : 0x1ff;
            if (count !== 9) assert.equal((input[(count - 1) >> 3] >>> ((count - 1) & 7)) & 1, 1);
            return shiftingChain(Array(9).fill(0)).scan("DR", input, count);
        }
        assert.ok(instruction === 0x1ff || instruction === 0x03f);
        return shiftingChain(Array(instruction === 0x1ff ? 2 : 38).fill(0)).scan(register, input, count);
    } };
    await assert.rejects(exploreSample(jtag, chain, { ...source, tdoFirst: source.tdoFirst.slice(1) }, async () => {}), /does not match/);
    assert.equal(instruction, undefined);
    const result = await exploreSample(jtag, chain, source, async phase => recorded.push(phase));
    assert.deepEqual(recorded, ["ir", "ir", "bypass", "bypass", "sample", "sample"]);
    assert.deepEqual([result.ir.measuredBits, result.bypassBits, result.leadingBypassBits, result.boundaryBits], [9, 1, 1, 37]);
});