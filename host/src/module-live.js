import { evaluateAssertions, verdict } from "./hil.js";

const physicalContract = Object.freeze({kind:"physical-module",direction:"routed-gpio",
    ownership:"firmware-lease",timing:"hardware-observed",sampledTrace:false});

// Caller owns the session and installed image. This adapter neither changes
// pin routes nor invents intermediate observations from a final snapshot.
export async function liveExperiment(model, scenario) {
    if (scenario.skip) return {verdict:"skipped"};
    const {trace,periodUs,parameters,bindings} = scenario;
    const executionContract = model.executionContract ?? physicalContract;
    const sampledTrace = executionContract.sampledTrace === true;
    if (!Array.isArray(trace) || !trace.length || trace.length > 100000 ||
        !Number.isInteger(periodUs) || periodUs < 1 || trace.length * periodUs > 300000000)
        throw Error("Expected 1–100000 steps and at most five minutes");
    const patches = [];
    for (const [tick,sample] of trace.entries()) {
        if (!sample || typeof sample !== "object" || Array.isArray(sample) ||
            (!sampledTrace && Object.keys(sample).some(key=>key !== "patch")) || (sample.patch && !tick && !sampledTrace))
            return {verdict:"unsupported",reason:"Physical traces accept patches after tick zero only"};
        if (sample.patch) patches.push({tick,values:sample.patch});
    }
    const timeoutMs = 3000 + Math.ceil(trace.length * periodUs / 1000);
    const start = performance.now();
    const options = {periodUs,parameters,bindings,iterations:trace.length,renewMs:500};
    if (scenario.plan) options.plan = scenario.plan;
    if (scenario.routing) {
        if (sampledTrace) options.routing = scenario.routing;
        else if (model.plan) options.plan = model.plan(scenario.routing);
        else throw Error("Backend has no route planner");
    }
    if (sampledTrace) options.trace = trace;
    const run = await model.start(options);
    const controller = new AbortController();
    const events = [];
    let failure, status;
    const sequence = run.sequence(patches,{timeoutMs,signal:controller.signal})
        .catch(error=>{ failure = error; });
    run.on("renewalFailed",error=>{ failure = error; });
    try {
        for (;;) {
            const active = (await run.status()).state === "running";
            const batch = await run.drain();
            events.push(...batch.events);
            if (events.length > 100000 || performance.now()-start > timeoutMs)
                throw Error("Physical observation budget exceeded");
            if (failure) throw failure;
            if (!active && batch.events.length < 31) break;
            if (batch.events.length < 31) await new Promise(resolve=>setTimeout(resolve,10));
        }
        await sequence;
        if (failure) throw failure;
    } finally {
        controller.abort();
        status = await run.stopAndVerifyRelease();
        await sequence;
    }
    const metrics = await run.metrics(), results = await run.snapshot();
    const checks = evaluateAssertions({frames:run.frames ?? [],results,events,metrics},scenario.assertions ?? [],
        {requireMetricUncertainty:true});
    const complete = status.state === "done" && metrics.tick === BigInt(trace.length) &&
        !metrics.dropped && !metrics.queued && !status.overruns && metrics.revision === patches.length;
    return {executionContract,...(run.frames ? {frames:run.frames} : {}),
        verdict:complete ? verdict(checks) : "inconclusive",checks,status,metrics,results,events};
}
