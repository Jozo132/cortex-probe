import { readFile } from "node:fs/promises";
import { decodeNuLinkCapture } from "../src/debug/nulink-capture.js";

const [input] = process.argv.slice(2);
if (!input || process.argv.length !== 3) throw new Error("Usage: node host/cli/nulink-decode.js <report.json>");
const { fixture, logic } = JSON.parse(await readFile(input, "utf8"));
const pins = { rst: fixture.resetPin, dat: fixture.dataPin, clk: fixture.clockPin };
const decoded = logic.map(({ samples, trigger, gapUs, status, requestIndex, payload }) => ({
    requestIndex, payload, status,
    ...decodeNuLinkCapture(samples, { pins, trigger, gapUs, sampleHz: status.sampleHz }),
}));
console.log(JSON.stringify(decoded, null, 2));
