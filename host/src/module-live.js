import { assess, verdict } from "./hil.js";

// Caller owns the session and installed image. This adapter neither changes
// pin routes nor invents intermediate observations from a final snapshot.
export async function liveExperiment(model, scenario) {
    if (scenario.skip) return {verdict:"skipped"};
    const {trace,periodUs,parameters,bindings} = scenario;
    if (!Array.isArray(trace) || !trace.length || trace.length > 100000 ||
        !Number.isInteger(periodUs) || periodUs < 1 || trace.length * periodUs > 300000000)
        throw Error("Expected 1–100000 steps and at most five minutes");
    const patches = [];
    for (const [tick,sample] of trace.entries()) {
        if (Object.keys(sample).some(key=>key !== "patch") || (sample.patch && !tick))
            return {verdict:"unsupported",reason:"Physical traces accept patches after tick zero only"};
        if (sample.patch) patches.push({tick,values:sample.patch});
    }
    const timeoutMs = 3000 + Math.ceil(trace.length * periodUs / 1000);
    const start = performance.now();
    const run = await model.start({periodUs,parameters,bindings,iterations:trace.length,renewMs:500});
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
    const checks = (scenario.assertions ?? []).map(check => {
        let value;
        const stat = check.stat ?? "last";
        if (stat === "last") value = results[check.field];
        else if (stat === "events") value = events.filter(event=>event.type === check.type).length;
        else if (stat === "metric" && Object.hasOwn(metrics,check.field)) {
            const n = Number(metrics[check.field]);
            if (Number.isSafeInteger(n)) value = n;
        }
        const missingUncertainty = stat === "metric" && String(check.field).endsWith("Us") &&
            !Number.isFinite(check.uncertainty);
        return {...check,value,verdict:missingUncertainty ? "inconclusive" : assess(value,check)};
    });
    const complete = status.state === "done" && metrics.tick === BigInt(trace.length) &&
        !metrics.dropped && !metrics.queued && !status.overruns && metrics.revision === patches.length;
    return {verdict:complete ? verdict(checks) : "inconclusive",checks,status,metrics,results,events};
}
