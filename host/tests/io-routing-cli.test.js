import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { buildModule } from "../tools/build-module.mjs";

test("io plan CLI uses the shared profile planner without connecting to a probe", () => {
    const directory = mkdtempSync(resolve(tmpdir(), "io-plan-"));
    try {
        const modulePath = resolve(directory,"digital.module");
        const configPath = resolve(directory,"route.json");
        const schemaPath = resolve(import.meta.dirname,"../../modules/examples/digital.json");
        const cliPath = resolve(import.meta.dirname,"../cli/cortex-probe.js");
        buildModule(schemaPath,modulePath,0x20002000);
        const config = {
            boardProfile: {version:1,name:"carrier",revision:1,channels:{
                D2:{gpio:9,exposed:true,reserved:false,directions:["input"]},
                D7:{gpio:3,exposed:true,reserved:false,directions:["output"]}
            }},
            targetProfile: {version:1,name:"target",revision:1,identity:"STM32F103C8T6",
                family:"STM32F1",package:"LQFP48",pads:{PA0:{directions:["output"]},PA1:{directions:["input"]}}},
            fixture: {version:1,name:"fixture",revision:1,board:"carrier",target:"target",connections:{
                D2:{targetPad:"PA0",fixed:true,inverted:false},D7:{targetPad:"PA1",fixed:true,inverted:false}
            }},
            bindings: {input:"D2",output:"D7"}
        };
        const invoke = () => spawnSync(process.execPath,[cliPath,"io","plan",modulePath,configPath],{encoding:"utf8"});
        writeFileSync(configPath,JSON.stringify(config));
        const planned = invoke();
        assert.equal(planned.status,0,planned.stderr);
        const report = JSON.parse(planned.stdout);
        assert.equal(report.status,"host-plan-only");
        assert.deepEqual(report.gpioBindings,{input:9,output:3});
        assert.equal(report.firmwareValidationRequired,true);

        config.boardProfile.channels.D2.reserved = true;
        writeFileSync(configPath,JSON.stringify(config));
        const rejected = invoke();
        assert.equal(rejected.status,1);
        assert.match(rejected.stderr,/Board channel unavailable D2/);

        const streamPath = resolve(directory,"stream.module");
        const streamSchemaPath = resolve(import.meta.dirname,"../../modules/examples/mirror.json");
        buildModule(streamSchemaPath,streamPath,0x20002000);
        const streamConfig = {
            boardProfile: {version:1,name:"carrier",revision:1,channels:{
                D0:{gpio:0,exposed:true,reserved:false,directions:["input"]},
                D1:{gpio:1,exposed:true,reserved:false,directions:["input"]},
                D4:{gpio:4,exposed:true,reserved:false,directions:["output"]},
                D6:{gpio:6,exposed:true,reserved:false,directions:["output"]}
            }},
            targetProfile: {version:1,name:"target",revision:1,identity:"STM32F103C8T6",
                family:"STM32F1",package:"LQFP48",pads:{
                    PA0:{directions:["output"]},PA1:{directions:["output"]},
                    PA2:{directions:["input"]},PA3:{directions:["input"]}
                }},
            fixture: {version:1,name:"fixture",revision:1,board:"carrier",target:"target",connections:{
                D0:{targetPad:"PA0",fixed:true,inverted:false},D1:{targetPad:"PA1",fixed:true,inverted:false},
                D4:{targetPad:"PA2",fixed:true,inverted:false},D6:{targetPad:"PA3",fixed:true,inverted:false}
            }}
        };
        writeFileSync(configPath,JSON.stringify(streamConfig));
        const rejectedStream = spawnSync(process.execPath,[cliPath,"io","plan",streamPath,configPath],
            {encoding:"utf8"});
        assert.equal(rejectedStream.status,1);
        const diagnostic = JSON.parse(rejectedStream.stderr);
        assert.equal(diagnostic.status,"route-plan-rejected");
        assert.equal(diagnostic.code,"NO_CONSTRAINT_COMPATIBLE_ASSIGNMENT");
        assert.deepEqual(diagnostic.reasons,["Stream outputs must use adjacent GPIOs"]);
        assert.deepEqual(diagnostic.alternatives.out0.map(route=>route.gpio),[4,6]);
    } finally { rmSync(directory,{recursive:true,force:true}); }
});