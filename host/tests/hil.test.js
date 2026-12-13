import test from "node:test";
import assert from "node:assert/strict";
import { assess, discover, evaluateAssertions, sweep, verdict, reportArtifacts } from "../src/hil.js";

test("Uncertainty and missing critical data prevent a pass", () => {
    assert.equal(assess(5,{max:5,uncertainty:1}),"inconclusive");
    assert.equal(assess(6,{max:5,uncertainty:1}),"inconclusive");
    assert.equal(assess(7,{max:5,uncertainty:1}),"fail");
    assert.equal(assess(undefined,{max:5}),"inconclusive");
    assert.equal(verdict([]),"inconclusive");
});

test("Replay and physical observations share assertion evaluation", () => {
    const assertions = [{field:"position",min:2,max:4},
        {field:"events",stat:"events",type:1,min:1,max:1}];
    const replay = evaluateAssertions({frames:[{results:{position:3}}],events:[{type:1}]},assertions);
    const physical = evaluateAssertions({results:{position:3},events:[{type:1}]},assertions);
    assert.deepEqual(physical,replay);
    assert.equal(evaluateAssertions({metrics:{maxStepUs:10n}},
        [{field:"maxStepUs",stat:"metric",max:12}],{requireMetricUncertainty:true})[0].verdict,"inconclusive");
    assert.equal(evaluateAssertions({},[{field:"position",stat:"peak",min:0}])[0].verdict,"inconclusive");
});

test("Boundary reduction preserves the failing stimulus", async () => {
    const scenario = {parameters:{gain:1},trace:[0,0,1,0,0,0],seed:42};
    const run = async ({trace,parameters}) => {
        const checks = [{verdict:assess(Math.max(...trace)*parameters.gain,{max:14})}];
        return {verdict:verdict(checks),checks};
    };
    const result = await discover(run,scenario,{field:"gain",low:0,high:32});
    assert.equal(result.firstFailure,15);
    assert.deepEqual(result.reproduction.trace,[1]);
    assert.equal((await run(result.reproduction)).verdict,"fail");
    assert.equal(result.reproduction.seed,42);
    const campaign = () => sweep(run,scenario,{gain:[1,15,20]},{budget:5,random:true,seed:42});
    assert.deepEqual(await campaign(),await campaign());
    await assert.rejects(discover(run,scenario,{field:"gain",low:0,high:32,budget:4}),/budget/);
});

test("Report preserves logical signal levels and sample times", () => {
    const frames = [0,1].map(tick=>({tick,timeUs:tick*20,revision:0,outputs:tick*2,results:{position:tick}}));
    const {vcd,junit,csv} = reportArtifacts({frames,checks:[],verdict:"inconclusive"},
        {periodUs:20,trace:[{inputs:1},{}]});
    assert.match(vcd,/#20000000\n0!\n1"/);
    assert.match(junit,/<error/);
    assert.match(csv,/1,20,0,2,1/);
});

test("Comparison reports the earliest event, device or length divergence", async () => {
    const {firstDivergence} = await import("../src/hil.js");
    const a = {frames:[{tick:0},{tick:1,devices:[{duty:5}]}],events:[]};
    const b = structuredClone(a);
    assert.equal(firstDivergence(a,b),-1);
    b.frames.push({tick:2});
    assert.equal(firstDivergence(a,b),2);
    b.frames[1].devices[0].duty = 6;
    assert.equal(firstDivergence(a,b),1);
    b.events.push({tick:0,timeUs:0n});
    assert.equal(firstDivergence(a,b),0);
    assert.match(reportArtifacts({verdict:"skipped"},{}).junit,/<skipped/);
});

test("Physical scenarios require complete observations and release after a transport failure", async () => {
    const {liveExperiment} = await import("../src/module-live.js");
    const scenario = {trace:[{}],periodUs:5000,assertions:[{field:"count",min:1}]};
    let stopped = 0, dropped = 0;
    const run = {
        on(){},sequence:async()=>[],status:async()=>({state:"done"}),drain:async()=>({events:[]}),
        stopAndVerifyRelease:async()=>{ ++stopped; return {state:"done"}; },
        metrics:async()=>({tick:1n,dropped,revision:0,queued:0,maxStepUs:10n}),snapshot:async()=>({count:2})
    };
    const model = {start:async()=>run};
    assert.equal((await liveExperiment(model,scenario)).verdict,"pass");
    dropped = 1;
    assert.equal((await liveExperiment(model,scenario)).verdict,"inconclusive");
    dropped = 0;
    assert.equal((await liveExperiment(model,{...scenario,assertions:[{field:"absent",min:1}]})).verdict,"inconclusive");
    assert.equal((await liveExperiment(model,{...scenario,trace:[{inputs:1}]})).verdict,"unsupported");
    const timing = {field:"maxStepUs",stat:"metric",max:12};
    for (const [uncertainty,expected] of [[undefined,"inconclusive"],[3,"inconclusive"],[1,"pass"]])
        assert.equal((await liveExperiment(model,{...scenario,assertions:[{...timing,uncertainty}]})).verdict,expected);
    run.drain = async()=>{ throw Error("offline"); };
    await assert.rejects(liveExperiment(model,scenario),/offline/);
    assert.equal(stopped,7);
});
