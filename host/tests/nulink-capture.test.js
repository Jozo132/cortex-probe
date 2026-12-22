import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { decodeNuLinkCapture } from "../src/debug/nulink-capture.js";

const vectors = JSON.parse(readFileSync(new URL("./fixtures/n76e003-ocd-run-control.json", import.meta.url), "utf8"));
const expected = {
    d2: [{ operation: "halt" }],
    d1: [{ operation: "step" }, { operation: "stopped-pc", pc: 3 }],
    d3: [{ operation: "resume" }],
    d8: [{ operation: "state", state: "halted" }, { operation: "stopped-pc", pc: 0 }],
};

test("decode measured N76E003 OCD wire bursts and compare the reported PC to USB", () => {
    for (const { opcode, usbRequest, usbResponse, runs } of vectors) {
        const samples = runs.flatMap(([value, count]) => Array(count).fill(value << 15));
        const { runControl } = decodeNuLinkCapture(samples, {
            pins: { rst: 15, dat: 16, clk: 17 }, sampleHz: 10_000_000,
            trigger: { pin: 17, edge: "rising" },
        });
        assert.equal(usbRequest.slice(4, 6), opcode);
        assert.deepEqual(runControl, expected[opcode]);
        const pc = runControl.find(frame => frame?.operation === "stopped-pc")?.pc;
        if (pc !== undefined) assert.equal(pc, Buffer.from(usbResponse, "hex").readUInt32LE(6));
    }
});
