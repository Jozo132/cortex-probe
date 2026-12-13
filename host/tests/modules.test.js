import { test } from "node:test";
import assert from "node:assert/strict";
import { planModule } from "../src/modules.js";
import { parseMacroV3 } from "../src/macro-v3.js";
import { buildModule } from "../tools/build-module.mjs";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

test("Module binding and exact 64-bit run limits", () => {
    const schema = {abi:4, manifestCrc:42, endpoints:["a","b"], parameters:[{name:"gain", min:-8,max:8}]};
    const options = {bindings:{b:2,a:1}, parameters:{gain:-1}, periodUs:25, iterations:2n**60n};
    const data = planModule(schema, options);
    assert.deepEqual([...data.subarray(12,14)], [1,2]);
    assert.equal(data.readInt32LE(14), -1);
    assert.equal(data.readBigUInt64LE(26), 2n**60n);
    assert.throws(() => planModule(schema, {...options,bindings:{a:1,b:1}}));
    assert.throws(() => planModule(schema, {...options,parameters:{gain:9}}));
    assert.throws(() => planModule(schema, {...options,iterations:2**60}));
});

test("Reproducible M33 image with initialized data and BSS", () => {
    const dir = mkdtempSync(resolve(tmpdir(), "build-"));
    try {
        const build = () => buildModule(resolve(import.meta.dirname, "../../modules/examples/counter.json"),
            resolve(dir, "test.module"), 0x20002000);
        const first = build();
        assert.equal(first.sha256, build().sha256);
        assert.equal(first.dataBytes, 8);
        assert.equal(first.initialBytes, 4);
        const bytes = readFileSync(resolve(dir, "test.module"));
        bytes[bytes.length - 1] ^= 1;
        assert.throws(() => parseMacroV3(bytes));
    } finally { rmSync(dir, {recursive:true,force:true}); }
});
