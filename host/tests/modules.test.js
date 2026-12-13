import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { modules, planModule, planModuleIO } from "../src/modules.js";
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

test("ModuleRun rebind advances route generations without resetting identical bindings", async () => {
    const schema = {abi:4, name:"module", manifestCrc:42, endpoints:["sense","drive"],
        endpointDirections:["input","output"], parameters:[]};
    const requests = [];
    let generation = 0;
    let routeFeatures = 3;
    let activePins = [1,2], dropNextReply = false, malformedNextReply = false;
    const probe = {macros:{poll:async()=>({state:"done"})},request:async(command,data)=>{
        if (command === 0x66a) {
            const capabilities = Buffer.alloc(24);
            capabilities.writeUInt32LE(1,0);
            capabilities.writeUInt32LE(24,4);
            capabilities.writeUInt32LE(0xffff,8);
            capabilities.writeUInt32LE(8,12);
            capabilities.writeUInt32LE(routeFeatures,16);
            capabilities.writeUInt32LE(1,20);
            return capabilities;
        }
        if (command === 0x662) return Buffer.from([1,0,0,0]);
        if (command === 0x66b) {
            const status = Buffer.alloc(13 + activePins.length);
            status.writeUInt32LE(1,0);
            status.writeUInt32LE(1,4);
            status.writeUInt32LE(generation,8);
            status[12] = activePins.length;
            status.set(activePins,13);
            return status;
        }
        assert.equal(command,0x669);
        requests.push(Buffer.from(data));
        const nextPins = [...data.subarray(9)];
        if (nextPins.some((pin,index) => pin !== activePins[index])) ++generation;
        activePins = nextPins;
        const reply = Buffer.alloc(32);
        reply.writeUInt32LE(1,0);
        reply.writeUInt32LE(generation,4);
        if (requests.length === 1) {
            reply.writeBigUInt64LE(100n,8);
            reply.writeBigUInt64LE(103n,16);
            reply.writeBigUInt64LE(3n,24);
        }
        if (dropNextReply) {
            dropNextReply = false;
            throw Error("USB reply lost");
        }
        if (malformedNextReply) {
            malformedNextReply = false;
            return Buffer.from([1]);
        }
        return reply;
    }};
    const run = await modules(probe).start({bindings:{sense:1,drive:2},periodUs:10,parameters:{}},schema);
    assert.deepEqual(await run.rebind({bindings:{sense:30,drive:31}}),
        {routeRevision:1,releasedAtUs:100n,activatedAtUs:103n,acquisitionGapUs:3n});
    assert.deepEqual([...requests[0].subarray(0,11)],[1,0,0,0,0,0,0,0,2,30,31]);
    assert.deepEqual(run.bindings,{sense:30,drive:31});
    assert.deepEqual(await run.rebind({bindings:{sense:30,drive:31}}),
        {routeRevision:1,releasedAtUs:0n,activatedAtUs:0n,acquisitionGapUs:0n});
    assert.equal(requests[1].readUInt32LE(4),1);
    assert.deepEqual(await run.routeStatus(),{runId:1,routeRevision:1,bindings:{sense:30,drive:31}});
    await assert.rejects(run.rebind({bindings:{sense:30,drive:30}}),/Conflicting/);
    assert.equal(requests.length,2);
    dropNextReply = true;
    await assert.rejects(run.rebind({bindings:{sense:5,drive:7}}),/USB reply lost/);
    assert.equal(run.routeRevision,2);
    assert.deepEqual(run.bindings,{sense:5,drive:7});
    malformedNextReply = true;
    await assert.rejects(run.rebind({bindings:{sense:6,drive:8}}),/Invalid Module rebind result/);
    assert.equal(run.routeRevision,3);
    assert.deepEqual(run.bindings,{sense:6,drive:8});
    const rewiringPlan = {version:1,module:"module",manifestCrc:42,
        gpioBindings:{sense:5,drive:7},routes:[
            {endpoint:"sense",gpio:5,fixed:true},{endpoint:"drive",gpio:7,fixed:false}
        ],requiresRewiring:true};
    const requestCount = requests.length;
    routeFeatures = 1;
    await assert.rejects(run.rebind({plan:rewiringPlan,confirmRewiring:true}),/does not support warm Module rebind/);
    assert.equal(requests.length,requestCount);
    routeFeatures = 3;
    const unsupportedPlan = {version:1,module:"module",manifestCrc:42,
        gpioBindings:{sense:30,drive:31},routes:[
            {endpoint:"sense",gpio:30,fixed:true},{endpoint:"drive",gpio:31,fixed:true}
        ],requiresRewiring:false};
    await assert.rejects(run.rebind({plan:unsupportedPlan}),/does not advertise physical GPIO 30/);
    assert.equal(requests.length,requestCount);
    await assert.rejects(run.rebind({plan:rewiringPlan}),/confirmRewiring/);
    assert.equal(requests.length,requestCount);
    await run.rebind({plan:rewiringPlan,confirmRewiring:true});
    assert.equal(requests.length,requestCount+1);
});

test("Route capabilities expose implemented limits and qualification level", async () => {
    const probe = {macros:{list(){},inspect(){},describeV3(){}},request:async command=>{
        assert.equal(command,0x66a);
        const reply = Buffer.alloc(24);
        reply.writeUInt32LE(1,0);
        reply.writeUInt32LE(24,4);
        reply.writeUInt32LE(0xffff,8);
        reply.writeUInt32LE(8,12);
        reply.writeUInt32LE(3,16);
        reply.writeUInt32LE(1,20);
        return reply;
    }};
    assert.deepEqual(await modules(probe).routeCapabilities(),{version:1,gpioMask:0xffff,maxPorts:8,
        digital:true,warmRebind:true,unitTested:true,siliconQualified:false});
});

test("Versioned board, target, and fixture profiles resolve logical bindings", async () => {
    const schema = {abi:4,name:"gpio-demo",manifestCrc:42,endpoints:["sense","drive"],
        endpointDirections:["input","output"],parameters:[],devices:[]};
    const boardProfile = {version:1,name:"carrier",revision:2,channels:{
        D2:{gpio:9,exposed:true,reserved:false,directions:["input"]},
        D7:{gpio:3,exposed:true,reserved:false,directions:["output"]}
    }};
    const targetProfile = {version:1,name:"stm32-fixture-target",revision:4,identity:"STM32F103C8T6",
        family:"STM32F1",package:"LQFP48",pads:{PA0:{directions:["output"]},PA1:{directions:["input"]}}};
    const fixture = {version:1,name:"crossed-carrier",revision:3,board:"carrier",target:"stm32-fixture-target",
        connections:{D2:{targetPad:"PA0",fixed:true,inverted:false},D7:{targetPad:"PA1",fixed:true,inverted:false}}};
    const plan = planModuleIO(schema,{boardProfile,targetProfile,fixture,bindings:{sense:"D2",drive:"D7"}});
    assert.deepEqual(plan.gpioBindings,{sense:9,drive:3});
    assert.deepEqual(plan.routes.map(({endpoint,channel,gpio,targetPad})=>({endpoint,channel,gpio,targetPad})),[
        {endpoint:"sense",channel:"D2",gpio:9,targetPad:"PA0"},
        {endpoint:"drive",channel:"D7",gpio:3,targetPad:"PA1"}
    ]);
    assert.equal(plan.requiresRewiring,false);
    assert.equal(plan.firmwareValidationRequired,true);
    const movableFixture = {...fixture,connections:{...fixture.connections,
        D7:{...fixture.connections.D7,fixed:false}}};
    const rewiringPlan = planModuleIO(schema,{boardProfile,targetProfile,fixture:movableFixture,
        bindings:{sense:"D2",drive:"D7"}});
    assert.equal(rewiringPlan.requiresRewiring,true);
    let startRequests = 0;
    const capabilityReply = gpioMask => {
        const reply = Buffer.alloc(24);
        reply.writeUInt32LE(1,0);
        reply.writeUInt32LE(24,4);
        reply.writeUInt32LE(gpioMask,8);
        reply.writeUInt32LE(8,12);
        reply.writeUInt32LE(3,16);
        reply.writeUInt32LE(1,20);
        return reply;
    };
    const startProbe = {macros:{poll:async()=>({state:"done"})},request:async command=>{
        if (command === 0x66a) return capabilityReply(0xffff);
        assert.equal(command,0x662);
        ++startRequests;
        return Buffer.from([1,0,0,0]);
    }};
    await assert.rejects(modules(startProbe).start({plan:rewiringPlan,periodUs:100,parameters:{}},schema),
        /confirmRewiring/);
    assert.equal(startRequests,0);
    await modules(startProbe).start({plan:rewiringPlan,confirmRewiring:true,periodUs:100,parameters:{}},schema);
    assert.equal(startRequests,1);
    const automatic = planModuleIO(schema,{boardProfile,targetProfile,fixture});
    assert.equal(automatic.autoPlanned,true);
    assert.deepEqual(automatic.gpioBindings,{sense:9,drive:3});
    assert.throws(()=>planModuleIO(schema,{boardProfile,targetProfile,fixture,
        bindings:{sense:"D2",drive:"D7"},routeCapabilities:{version:1,gpioMask:1<<9,maxPorts:8,digital:true}}),
        /Physical GPIO 3 is outside current ABI 4 firmware support/);
    assert.throws(()=>planModuleIO(schema,{boardProfile,targetProfile,fixture,
        bindings:{sense:"D2",drive:"D7"},routeCapabilities:{version:1,gpioMask:0xffff,maxPorts:1,digital:true}}),
        /logical port capacity/);
    assert.throws(()=>planModuleIO(schema,{boardProfile,targetProfile,fixture,
        bindings:{sense:"D2",drive:"D2"}}),/Duplicate board channel/);
    const reservedBoard = {...boardProfile,channels:{...boardProfile.channels,
        D2:{...boardProfile.channels.D2,reserved:true}}};
    assert.throws(()=>planModuleIO(schema,{boardProfile:reservedBoard,targetProfile,fixture,
        bindings:{sense:"D2",drive:"D7"}}),/unavailable/);
    assert.throws(()=>planModuleIO(schema,{boardProfile,targetProfile,
        fixture:{...fixture,connections:{...fixture.connections,D2:null}},bindings:{sense:"D2",drive:"D7"}}),/disconnected/);
    const inputOnlyTarget = {...targetProfile,pads:{...targetProfile.pads,PA0:{directions:["input"]}}};
    assert.throws(()=>planModuleIO(schema,{boardProfile,targetProfile:inputOnlyTarget,fixture,
        bindings:{sense:"D2",drive:"D7"}}),/Target pad direction mismatch/);
    assert.throws(()=>planModuleIO(schema,{boardProfile,targetProfile,
        fixture:{...fixture,connections:{...fixture.connections,D2:{...fixture.connections.D2,inverted:true}}},
        bindings:{sense:"D2",drive:"D7"}}),/inversion is not implemented/);
    const unsupportedBoard = {...boardProfile,channels:{...boardProfile.channels,
        D8:{gpio:19,exposed:true,reserved:false,directions:["output"]}}};
    assert.throws(()=>planModuleIO({...schema,endpoints:["drive"],endpointDirections:["output"]},
        {boardProfile:unsupportedBoard,targetProfile,fixture:{...fixture,connections:{D8:{targetPad:"PA1",fixed:true,inverted:false}}},
            bindings:{drive:"D8"}}),/outside current ABI 4 firmware support/);
    const wideCapabilities = {version:1,gpioMask:0x80000040,maxPorts:8,digital:true};
    const wideBoard = {...boardProfile,channels:{
        D31:{gpio:31,exposed:true,reserved:false,directions:["output"]},
        D6:{gpio:6,exposed:true,reserved:false,directions:["output"]}
    }};
    const wideFixture = {...fixture,connections:{
        D31:{targetPad:"PA1",fixed:true,inverted:false},D6:{targetPad:"PA1",fixed:true,inverted:false}
    }};
    const outputSchema = {...schema,endpoints:["drive"],endpointDirections:["output"]};
    assert.deepEqual(planModuleIO(outputSchema,{boardProfile:wideBoard,targetProfile,fixture:wideFixture,
        bindings:{drive:"D31"},routeCapabilities:wideCapabilities}).gpioBindings,{drive:31});
    const widePlan = planModuleIO(outputSchema,{boardProfile:wideBoard,targetProfile,fixture:wideFixture,
        routeCapabilities:wideCapabilities});
    assert.deepEqual(widePlan.gpioBindings,{drive:31});
    assert.equal(planModule(outputSchema,{bindings:widePlan.gpioBindings,parameters:{},periodUs:100})[12],31);
    let wideStartRequests = 0;
    const restrictedProbe = {macros:{poll:async()=>({state:"done"})},request:async command=>{
        if (command === 0x66a) return capabilityReply(0xffff);
        ++wideStartRequests;
        return Buffer.from([1,0,0,0]);
    }};
    await assert.rejects(modules(restrictedProbe).start({plan:widePlan,periodUs:100,parameters:{}},outputSchema),
        /does not advertise physical GPIO 31/);
    assert.equal(wideStartRequests,0);
    assert.throws(()=>planModuleIO({...schema,endpoints:["out0","out1"],
        endpointDirections:["output","output"],stream:true},{boardProfile,targetProfile,fixture}),
        /board-channel and target-pad assignment/);

    let requestData;
    const probe = {macros:{poll:async()=>({state:"done"})},request:async(command,data)=>{
        if (command === 0x66a) return capabilityReply(0xffff);
        assert.equal(command,0x662);
        requestData=data;
        return Buffer.from([1,0,0,0]);
    }};
    const run = await modules(probe).start({plan,periodUs:100,parameters:{}},schema);
    assert.deepEqual([...requestData.subarray(12,14)],[9,3]);
    assert.deepEqual(run.bindings,{sense:9,drive:3});
    assert.equal(run.routingPlan.fixture.name,"crossed-carrier");
});

test("Automatic route planning respects stream adjacency and peripheral mux resources", () => {
    const profiles = specs => {
        const channels = {}, pads = {}, connections = {};
        for (const [channelId,gpio,direction] of specs) {
            const targetPad = "P_" + channelId;
            channels[channelId] = {gpio,exposed:true,reserved:false,directions:[direction]};
            pads[targetPad] = {directions:[direction === "input" ? "output" : "input"]};
            connections[channelId] = {targetPad,fixed:true,inverted:false};
        }
        const boardProfile = {version:1,name:"probe",revision:1,channels};
        const targetProfile = {version:1,name:"target",revision:1,identity:"mcu",family:"cortex-m",
            package:"QFN",pads};
        const fixture = {version:1,name:"fixture",revision:1,board:"probe",target:"target",connections};
        return {boardProfile,targetProfile,fixture};
    };
    const stream = {abi:4,name:"stream",manifestCrc:10,endpoints:["out0","out1"],
        endpointDirections:["output","output"],parameters:[],devices:[],stream:true};
    const streamPlan = planModuleIO(stream,profiles([["A",4,"output"],["B",5,"output"],["C",7,"output"]]));
    assert.deepEqual(streamPlan.gpioBindings,{out0:4,out1:5});
    assert.throws(()=>planModuleIO(stream,profiles([["A",4,"output"],["B",7,"output"]])),error=>{
        assert.equal(error.code,"NO_CONSTRAINT_COMPATIBLE_ASSIGNMENT");
        assert.deepEqual(error.reasons,["Stream outputs must use adjacent GPIOs"]);
        assert.deepEqual(error.alternatives.out0.map(route=>route.gpio),[4,7]);
        return true;
    });

    const sparse = planModuleIO(stream,{...profiles([["A",4,"output"],["B",7,"output"]]),
        routeCapabilities:{version:1,digital:true,maxPorts:8,gpioMask:65535,splitPair:true}});
    assert.deepEqual(sparse.stream,{backend:"pio-set-side",stateMachines:1,dmaChannels:2,
        outputWords:17,captureWords:0,minimumHoldNs:1000,captureTickNs:250});

    const uart = {abi:4,name:"uart",manifestCrc:11,endpoints:["rx","tx"],
        endpointDirections:["input","output"],parameters:[],devices:[
            {kind:"uart",rate:9600,bits:8,format:0,rx:"rx",tx:"tx"}
        ]};
    const uartPlan = planModuleIO(uart,profiles([
        ["A",3,"input"],["B",1,"input"],["C",6,"output"],["D",2,"output"]
    ]));
    assert.deepEqual(uartPlan.gpioBindings,{rx:3,tx:2});
    assert.throws(()=>planModuleIO(uart,profiles([["A",3,"input"],["B",6,"output"]])),error=>{
        assert.equal(error.code,"NO_CONSTRAINT_COMPATIBLE_ASSIGNMENT");
        assert.deepEqual(error.reasons,["UART needs odd RX and even TX on the same instance"]);
        assert.equal(error.alternatives.tx[0].gpio,6);
        return true;
    });

    const dualUart = {abi:4,name:"dual-uart",manifestCrc:12,endpoints:["rx0","tx0","rx1","tx1"],
        endpointDirections:["input","output","input","output"],parameters:[],devices:[
            {kind:"uart",rate:9600,bits:8,format:0,rx:"rx0",tx:"tx0"},
            {kind:"uart",rate:9600,bits:8,format:0,rx:"rx1",tx:"tx1"}
        ]};
    const dualPlan = planModuleIO(dualUart,profiles([
        ["A",1,"input"],["B",3,"input"],["C",5,"input"],
        ["D",0,"output"],["E",2,"output"],["F",4,"output"]
    ]));
    const uartUnit = pin => [0,1,1,0][pin >> 2];
    assert.notEqual(uartUnit(dualPlan.gpioBindings.rx0),uartUnit(dualPlan.gpioBindings.rx1));
    assert.throws(()=>planModuleIO(dualUart,profiles([
        ["A",1,"input"],["B",3,"input"],["C",0,"output"],["D",2,"output"]
    ])),/Resource conflict on uart0/);

    const spi = {abi:4,name:"spi",manifestCrc:13,endpoints:["rx","select","clock","tx"],
        endpointDirections:["input","output","output","output"],parameters:[],devices:[
            {kind:"spi",rate:1000000,bits:8,format:0,rx:"rx",select:"select",clock:"clock",tx:"tx"}
        ]};
    assert.deepEqual(planModuleIO(spi,profiles([
        ["A",0,"input"],["B",1,"output"],["C",2,"output"],["D",3,"output"]
    ])).gpioBindings,{rx:0,select:1,clock:2,tx:3});

    const spiPeripheral = {...spi,name:"spi-peripheral",manifestCrc:14,
        endpointDirections:["input","input","input","output"],devices:[
            {kind:"spiPeripheral",rate:1000000,bits:8,format:0,
                rx:"rx",select:"select",clock:"clock",tx:"tx"}
        ]};
    assert.deepEqual(planModuleIO(spiPeripheral,profiles([
        ["A",0,"input"],["B",1,"input"],["C",2,"input"],["D",3,"output"]
    ])).gpioBindings,{rx:0,select:1,clock:2,tx:3});

    const pwm = {abi:4,name:"pwm-pair",manifestCrc:15,endpoints:["out0","out1"],
        endpointDirections:["output","output"],parameters:[],devices:[
            {kind:"pwm",rate:500,bits:0,format:0,out:"out0"},
            {kind:"pwm",rate:500,bits:0,format:0,out:"out1"}
        ]};
    assert.deepEqual(planModuleIO(pwm,profiles([
        ["A",2,"output"],["B",3,"output"],["C",4,"output"]
    ])).gpioBindings,{out0:2,out1:4});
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

test("Fixture route changes preserve the compiled Module image", async () => {
    const dir = mkdtempSync(resolve(tmpdir(), "route-image-"));
    try {
        const path = resolve(dir, "digital.module");
        const schema = buildModule(resolve(import.meta.dirname, "../../modules/examples/digital.json"),
            path, 0x20002000);
        const image = readFileSync(path);
        const hash = createHash("sha256").update(image).digest("hex");
        const config = (name, inputGpio, outputGpio) => ({
            boardProfile: {version:1,name:"board-"+name,revision:1,channels:{
                SENSE:{gpio:inputGpio,exposed:true,reserved:false,directions:["input"]},
                DRIVE:{gpio:outputGpio,exposed:true,reserved:false,directions:["output"]}
            }},
            targetProfile: {version:1,name:"target",revision:1,identity:"target",family:"cortex-m",
                package:"QFN",pads:{PA0:{directions:["output"]},PA1:{directions:["input"]}}},
            fixture: {version:1,name:"fixture-"+name,revision:1,board:"board-"+name,target:"target",
                connections:{SENSE:{targetPad:"PA0",fixed:true,inverted:false},
                    DRIVE:{targetPad:"PA1",fixed:true,inverted:false}}},
            bindings:{input:"SENSE",output:"DRIVE"}
        });
        const plans = [planModuleIO(schema,config("a",9,3)),planModuleIO(schema,config("b",12,5))];
        const capabilities = Buffer.alloc(24);
        capabilities.writeUInt32LE(1,0);
        capabilities.writeUInt32LE(24,4);
        capabilities.writeUInt32LE(0xffff,8);
        capabilities.writeUInt32LE(8,12);
        capabilities.writeUInt32LE(3,16);
        capabilities.writeUInt32LE(1,20);
        const requests = [];
        const probe = {macros:{poll:async()=>({state:"done"})},request:async(command,data)=>{
            if (command === 0x66a) return capabilities;
            assert.equal(command,0x662);
            requests.push(Buffer.from(data));
            return Buffer.from([1,0,0,0]);
        }};
        for (const plan of plans)
            await modules(probe).start({plan,periodUs:100,parameters:{invert:0}},schema);
        const withoutRoutes = data => Buffer.concat([data.subarray(0,12),data.subarray(14)]);
        assert.deepEqual([...requests[0].subarray(12,14)],[9,3]);
        assert.deepEqual([...requests[1].subarray(12,14)],[12,5]);
        assert.deepEqual(withoutRoutes(requests[0]),withoutRoutes(requests[1]));
        assert.equal(createHash("sha256").update(readFileSync(path)).digest("hex"),hash);
    } finally { rmSync(dir,{recursive:true,force:true}); }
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
        assert.doesNotThrow(()=>plan(3,2));
        assert.throws(()=>plan(2,4),/adjacent/);
        const image = readFileSync(path);
        image[55] &= ~2;
        assert.throws(()=>parseMacroV3(image),/timestamped/);
    } finally { rmSync(dir,{recursive:true,force:true}); }
});

test("Stream planning admits exactly the ordered adjacent GPIO pairs", () => {
    const schema = {abi:4,manifestCrc:42,endpoints:["out0","out1"],
        endpointDirections:["output","output"],parameters:[],stream:true};
    let admitted = 0;
    for (let first = 0; first < 16; ++first) {
        for (let second = 0; second < 16; ++second) {
            if (first === second) continue;
            const plan = () => planModule(schema,{periodUs:300,parameters:{},bindings:{out0:first,out1:second}});
            if (Math.abs(first - second) === 1) {
                assert.doesNotThrow(plan);
                ++admitted;
            } else assert.throws(plan,/adjacent/);
        }
    }
    assert.equal(admitted,30);
});

test("Direct digital routing preserves every ordered distinct GPIO pair", () => {
    const channels = {}, pads = {}, connections = {};
    for (let gpio = 0; gpio < 16; ++gpio) {
        const channel = "D" + gpio, targetPad = "P" + gpio;
        channels[channel] = {gpio,exposed:true,reserved:false,directions:["input","output"]};
        pads[targetPad] = {directions:["input","output"]};
        connections[channel] = {targetPad,fixed:true,inverted:false};
    }
    const schema = {abi:4,name:"digital",manifestCrc:42,endpoints:["sense","drive"],
        endpointDirections:["input","output"],parameters:[],devices:[]};
    const config = {boardProfile:{version:1,name:"board",revision:1,channels},
        targetProfile:{version:1,name:"target",revision:1,identity:"target",family:"cortex-m",
            package:"QFN",pads},
        fixture:{version:1,name:"fixture",revision:1,board:"board",target:"target",connections}};
    let checked = 0;
    for (let input = 0; input < 16; ++input) {
        for (let output = 0; output < 16; ++output) {
            if (input === output) continue;
            const plan = planModuleIO(schema,{...config,bindings:{sense:"D"+input,drive:"D"+output}});
            assert.deepEqual(plan.gpioBindings,{sense:input,drive:output});
            const data = planModule(schema,{periodUs:10,parameters:{},bindings:plan.gpioBindings});
            assert.deepEqual([...data.subarray(12,14)],[input,output]);
            ++checked;
        }
    }
    assert.equal(checked,240);
});

test("Prepared routes use a run-scoped token and a 64-bit schedule", async () => {
    const schema = {abi:4,name:"io",manifestCrc:42,endpoints:["input","output"],
        endpointDirections:["input","output"],parameters:[]};
    const probe = {macros:{},request:async(command,data)=>{
        if (command === 0x662) return Buffer.from([8,0,0,0]);
        if (command === 0x66a) {
            const caps = Buffer.alloc(24);
            [1,24,65535,8,7,1].forEach((v,i)=>caps.writeUInt32LE(v,i*4));
            return caps;
        }
        const reply = Buffer.alloc(64);
        reply.writeUInt32LE(27);
        if (command === 0x66c) {
            assert.deepEqual([...data],[8,0,0,0,0,0,0,0,2,4,5,1]);
            reply.writeUInt32LE(1,4);
        } else {
            assert.equal(command,0x66d);
            assert.equal(data.readUInt32LE(4),27);
            assert.equal(data[9],1);
            if (data[8]===1) assert.equal(data.readBigUInt64LE(10),2n**54n);
            reply.writeUInt32LE(data[8]===1?2:4,4);
        }
        return reply;
    }};
    const run = await modules(probe).start({bindings:{input:0,output:2},periodUs:5000,parameters:{}},schema);
    const tx = await run.prepareRebind({bindings:{input:4,output:5}});
    assert.equal(tx.state,"prepared");
    await assert.rejects(run.commitRebind(tx.token,{tick:1,atUs:2}),/tick or/);
    assert.equal((await run.commitRebind(tx.token,{tick:2n**54n})).state,"scheduled");
    assert.equal((await run.cancelRebind(tx.token)).state,"cancelled");
    assert.equal(run.routeRevision,0);
});

test("Split pair capability admits all 240 permutations with a fixed DMA budget", () => {
    const schema = {abi:4,name:"pair",manifestCrc:42,endpoints:["a","b"],
        endpointDirections:["output","output"],parameters:[],stream:true};
    const routeCapabilities = {version:1,digital:true,maxPorts:8,gpioMask:65535,splitPair:true};
    for (let a=0;a<16;a++) for (let b=0;b<16;b++) {
        const options = {bindings:{a,b},parameters:{},periodUs:300,routeCapabilities};
        if (a===b) assert.throws(()=>planModule(schema,options),/Conflicting/);
        else assert.deepEqual([...planModule(schema,options).subarray(12,14)],[a,b]);
    }
});

test("Idle stream migration preserves unspecified bindings and negotiates firmware features",async()=>{
    const schema = {abi:4,name:"pair",manifestCrc:42,endpoints:["in","a","b"],
        endpointDirections:["input","output","output"],parameters:[],stream:true,edges:true};
    let features=15;
    const probe={macros:{},request:async(command,data)=>{
        if (command===0x66a) {
            const d=Buffer.alloc(24);
            [1,24,65535,8,features,1].forEach((v,i)=>d.writeUInt32LE(v,4*i));
            return d;
        }
        if (command===0x662) return Buffer.from([1,0,0,0]);
        assert.equal(command,0x669);
        assert.deepEqual([...data.subarray(9)],[0,6,3]);
        const out=Buffer.alloc(32);
        out.writeUInt32LE(1);
        out.writeUInt32LE(1,4);
        return out;
    }};
    const run=await modules(probe).start({bindings:{in:0,a:2,b:3},parameters:{},periodUs:3000},schema);
    await assert.rejects(run.rebind({bindings:{a:6}}),/idle stream/);
    features=31;
    await run.rebind({bindings:{a:6}});
    assert.deepEqual(run.bindings,{in:0,a:6,b:3});
    await assert.rejects(run.rebind({timePolicy:"continue",bindings:{b:1}}),/freeze/);
});

test("Live plan filters by active grant, checks target package and binds exact configuration",async()=>{
    const schema = {abi:4,name:"io",manifestCrc:42,endpoints:["out"],
        endpointDirections:["output"],parameters:[]};
    const env=Buffer.alloc(88);
    env.writeUInt16LE(1);
    env.writeUInt16LE(12,16);
    env.writeUInt16LE(8,18);
    env.writeUInt16LE(12,60);
    env.writeUInt16LE(13,62);
    env[22]=1;
    let sent=0;
    const api=modules({macros:{},request:async(command,data)=>{
        if (command===0x66e) return env;
        if (command===0x66a) {
            const d=Buffer.alloc(24);
            [1,24,65535,8,131,1].forEach((v,i)=>d.writeUInt32LE(v,4*i));
            return d;
        }
        assert.equal(command,0x66f);
        assert.equal(data.readUInt16LE(0),0x662);
        assert.deepEqual(data.subarray(2,90),env);
        assert.equal(data[102],3);
        sent++;
        return Buffer.from([1,0,0,0]);
    }});
    const output=gpio=>({gpio,exposed:true,reserved:false,directions:["output"]});
    const input=position=>({position,directions:["input"]});
    const link=targetPad=>({targetPad,fixed:true,inverted:false});
    const config={boardProfile:{name:"board",version:1,revision:1,channels:{left:output(2),right:output(3)}},
        targetProfile:{name:"chip",version:1,revision:1,identity:"chip",family:"virtual",package:"QFN",
            pads:{A:input(12),B:input(13)}},
        fixture:{name:"fixture",version:1,revision:1,board:"board",target:"chip",connections:{left:link("A"),right:link("B")}},
        routeCapabilities:await api.routeCapabilities()};
    const plan=api.planIO(schema,config);
    assert.deepEqual(plan.gpioBindings,{out:3});
    config.targetProfile.pads.B.position=14;
    assert.throws(()=>api.planIO(schema,config),/No compatible/);
    const settings={plan,parameters:{},periodUs:5000};
    await api.start(settings,schema);
    env.writeUInt32LE(1,8);
    await assert.rejects(api.start(settings,schema),/Stale pinout/);
    assert.equal(sent,1);
});

test("Joint planning honors partial assignments, target remap, voltage and resource limits",async()=>{
    const {findModuleRoutes}=await import("../src/modules.js");
    const schema={abi:4,name:"timer",manifestCrc:42,endpoints:["first","second"],
        endpointDirections:["input","input"],edges:true};
    const channel=gpio=>({gpio,voltageMv:3300,exposed:true,reserved:false,directions:["input"]});
    const pad=position=>({position,voltageMv:3300,directions:["output"]});
    const wire=targetPad=>({targetPad,voltageMv:3300,seriesOhms:470,fixed:true,inverted:false});
    const config={boardProfile:{name:"board",version:1,revision:1,channels:{left:channel(9),right:channel(0),third:channel(3)}},
        targetProfile:{name:"chip",version:1,revision:1,identity:"STM32F103C8T6",family:"STM32F1",package:"LQFP48",
            pads:{PA0:pad(10),PA1:pad(11),PA2:pad(12)}},
        fixture:{name:"fixture",version:1,revision:1,board:"board",target:"chip",
            connections:{left:wire("PA0"),right:wire("PA1"),third:wire("PA2")}},
        requireElectrical:true,bindings:{first:"left"},preferred:{second:"third"}};
    const routes=findModuleRoutes(schema,config);
    assert.deepEqual(routes.map(p=>p.gpioBindings.second),[3,0]);
    assert.deepEqual(planModuleIO(schema,{...config,excluded:["third"]}).gpioBindings,{first:9,second:0});
    assert.throws(()=>planModuleIO(schema,{...config,available:{stateMachines:1}}),/Insufficient/);
    assert.throws(()=>planModuleIO(schema,{...config,requirements:{captureTickNs:250}}),/Unsupported timing/);
    assert.throws(()=>planModuleIO(schema,{...config,maxSearchNodes:1}),/limit/);
    config.catalogue=JSON.parse(readFileSync(resolve(import.meta.dirname,
        "../../tools/mcu_data_generated/data/stm32/mcu/stm32f103c8.json")));
    config.targetSignals={first:"TIM2_CH1",second:"TIM2_CH2"};
    const matched=planModuleIO(schema,config);
    assert.deepEqual(matched.gpioBindings,{first:9,second:0});
    assert.equal(matched.targetRouting.configuration["AFIO.MAPR.TIM2_REMAP"],0);
    assert.equal(matched.electricalValidation,"declared-voltage-match");
    assert.throws(()=>planModuleIO(schema,{...config,configuration:{"AFIO.MAPR.TIM2_REMAP":3}}));
    config.targetProfile.pads.PA1.position=13;
    assert.throws(()=>planModuleIO(schema,config),/package assignment/);
    config.targetProfile.pads.PA0.voltageMv=5000;
    assert.throws(()=>planModuleIO(schema,config),/No compatible board route/);
});
