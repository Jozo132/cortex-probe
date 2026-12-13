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

test("Device plans reject mux and shared PWM slice conflicts", async () => {
    const {planDevices,encodeDevices,decodeDevices} = await import("../src/module-devices.js");
    const devices = [{kind:"uart",rate:9600,rx:"a",tx:"b",parity:"even",stopBits:2},
        {kind:"pwm",rate:500,out:"c"}];
    const endpoints = ["a","b","c"].map((name,i)=>({name,direction:i?"output":"input"}));
    const data = encodeDevices({devices,endpoints});
    const result = decodeDevices(data,0,2,endpoints.map(e=>e.name),endpoints.map(e=>e.direction));
    assert.equal(result[0].parity,"even");
    assert.equal(result[0].stopBits,2);
    assert.deepEqual(planDevices(result,{a:1,b:2,c:4}),["uart0","pwm2"]);
    assert.throws(()=>planDevices(result,{a:1,b:6,c:4}),/UART/);
    assert.throws(()=>planDevices([devices[1],{kind:"pwm",out:"d"}],{c:2,d:3}),/conflict/);
    assert.throws(()=>encodeDevices({devices:[devices[0],devices[0]],endpoints}),/conflicting/);
    data[8] = 9;
    assert.throws(()=>decodeDevices(data,0,2,["a","b","c"],["input","output","output"]),/Unknown/);
});

test("Run streams report lost records and reject an unacknowledged sequence", async () => {
    const {modules} = await import("../src/modules.js");
    const probe = {macros:{poll:async()=>({state:"done"})},request: async cmd => {
        if (cmd === 0x662) return Buffer.from([1,0,0,0]);
        if (cmd === 0x667) return Buffer.alloc(68);
        if (cmd === 0x666) {
            const batch = Buffer.alloc(68);
            batch.writeUInt32LE(1,4);
            batch.writeUInt32LE(4,36);
            return batch;
        }
        assert.equal(cmd,0x665);
    }};
    const run = await modules(probe).start({periodUs:5,parameters:{x:1}},
        {abi:4,manifestCrc:42,endpoints:[],parameters:[{name:"x",min:0,max:10}]});
    const gaps = [];
    run.on("gap",gap=>gaps.push(gap));
    await run.drain();
    assert.deepEqual(gaps,[{expected:2,actual:4,missing:2}]);
    await assert.rejects(run.sequence([{values:{x:2}}]),/ended before patch/);
});

test("DMA pair output requires ordered adjacent leases and edge capture", () => {
    const dir = mkdtempSync(resolve(tmpdir(), "stream-"));
    try {
        const path = resolve(dir,"mirror.module");
        const schema = buildModule(resolve(import.meta.dirname,"../../modules/examples/mirror.json"),path,0x20002000);
        const parameters = {controller:1,load:0,width_us:5,trip:100};
        const plan = (out0,out1) => planModule(schema,{periodUs:300,parameters,bindings:{in0:0,in1:1,out0,out1}});
        assert(schema.stream && schema.edges);
        assert.doesNotThrow(()=>plan(2,3));
        assert.throws(()=>plan(2,4),/consecutive/);
        assert.throws(()=>plan(3,2),/consecutive/);
        const image = readFileSync(path);
        image[55] &= ~2;
        assert.throws(()=>parseMacroV3(image),/timestamped/);
    } finally { rmSync(dir,{recursive:true,force:true}); }
});
