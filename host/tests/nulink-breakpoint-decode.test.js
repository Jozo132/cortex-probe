import test from "node:test";
import assert from "node:assert/strict";
import { decodeRunControl } from "../src/debug/nulink-capture.js";

// Physical bursts captured from Nu-Link1 requests C0(1,addr,slot) and C1(1,0,0) on the N76E003AT20.
const vectors = [
    ["1111111111111111111111111111000101111010100000000100000000000000011010110101100000000000000011", { operation: "breakpoint-set", slot: 1, address: 0x0010 }],
    ["1111111111111111111111111111000101111010110001100010010000000000011010110101110000000000000011", { operation: "breakpoint-set", slot: 2, address: 0x0123 }],
    ["1111111111111111111111111111000101111010100001100010010000000000011010110101100000000000000011", { operation: "breakpoint-set", slot: 1, address: 0x0123 }],
    ["11111111111111111111111111110001010110101000000000000000011", { operation: "breakpoint-clear-all" }],
];

test("decodes Nu-Link hardware breakpoint install and clear bursts", () => {
    for (const [bits, expected] of vectors) assert.deepEqual(decodeRunControl(bits), expected);
});
