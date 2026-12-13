import { replayModule } from "./module-emu.js";
import { captureVcd } from "./vcd.js";

export function assess(value, {min = -Infinity, max = Infinity, uncertainty = 0}) {
    if (!Number.isFinite(value) || !Number.isFinite(uncertainty) || uncertainty < 0 ||
        !(min <= max) || (min === -Infinity && max === Infinity)) return "inconclusive";
    if (value + uncertainty < min || value - uncertainty > max) return "fail";
    if (value - uncertainty < min || value + uncertainty > max) return "inconclusive";
    return "pass";
}

export function verdict(checks) {
    if (!checks.length) return "inconclusive";
    return checks.some(c => c.verdict === "fail") ? "fail" :
        checks.every(c => c.verdict === "pass") ? "pass" : "inconclusive";
}

export function evaluateAssertions({frames = [], events = [], metrics = {}, results = {}}, assertions,
    {requireMetricUncertainty = false} = {}) {
    return assertions.map(check => {
        const series = frames.map(frame => check.field === "outputs" ? frame.outputs : frame.results[check.field]);
        const stat = check.stat ?? "last";
        let value;
        switch (stat) {
            case "last":
                value = Object.hasOwn(results, check.field) ? results[check.field] : series.at(-1);
                break;
            case "at": value = series[check.tick]; break;
            case "min": if (series.length) value = series.reduce((a,b) => Math.min(a,b),Infinity); break;
            case "max": if (series.length) value = series.reduce((a,b) => Math.max(a,b),-Infinity); break;
            case "peak": if (series.length) value = series.reduce((a,b) => Math.max(a,Math.abs(b)),0); break;
            case "mean": if (series.length) value = series.reduce((a,b) => a+b,0)/series.length; break;
            case "events": value = events.filter(event => event.type === check.type).length; break;
            case "metric": {
                const metric = metrics[check.field];
                if (typeof metric === "bigint") {
                    const number = Number(metric);
                    if (Number.isSafeInteger(number)) value = number;
                } else if (Number.isFinite(metric)) value = metric;
                break;
            }
            default: throw Error("Unsupported statistic");
        }
        const missingUncertainty = requireMetricUncertainty && stat === "metric" &&
            String(check.field).endsWith("Us") && !Number.isFinite(check.uncertainty);
        return {...check,value,verdict:missingUncertainty ? "inconclusive" : assess(value,check)};
    });
}

// Compare all observable channels, including a candidate-only tail.
export function firstDivergence(before, after) {
    const encode = item => JSON.stringify(item, (_,v) => typeof v === "bigint" ? String(v) : v);
    let first = Infinity;
    for (const channel of ["frames","events"]) {
        const a = before[channel], b = after[channel];
        for (let i=0; i<Math.max(a.length,b.length); ++i) {
            if (encode(a[i]) === encode(b[i])) continue;
            first = Math.min(first, a[i]?.tick ?? Infinity, b[i]?.tick ?? Infinity);
            break;
        }
    }
    return first === Infinity ? -1 : first;
}

export async function experiment(backend, scenario) {
    if (scenario.skip) return {verdict:"skipped",frames:[],events:[],checks:[]};
    if (!scenario.trace?.length || scenario.trace.length > 100000) throw Error("Trace must contain 1–100000 samples");
    const {frames,events} = await replayModule({...backend, periodUs:scenario.periodUs,
        parameters:scenario.parameters, trace:scenario.trace, routing:scenario.routing ?? backend.routing});
    const checks = evaluateAssertions({frames,events},scenario.assertions ?? []);
    const result = frames.length === scenario.trace.length ? verdict(checks) : "inconclusive";
    return {verdict:result, checks, frames, events};
}

export async function sweep(run, scenario, axes, {budget = 100, seed = 1, random = false} = {}) {
    if (!Number.isSafeInteger(budget) || budget < 1 || budget > 10000) throw RangeError("Invalid run budget");
    const keys = Object.keys(axes);
    if (!keys.length || keys.some(k => !Array.isArray(axes[k]) || !axes[k].length)) throw Error("Missing sweep axis");
    const count = keys.reduce((n,k) => n*axes[k].length,1);
    let state = seed >>> 0;
    const cases = [];
    for (let i=0; i < (random ? budget : Math.min(count,budget)); ++i) {
        let index = i;
        const parameters = {...scenario.parameters};
        for (const key of keys) {
            const values = axes[key];
            state = (Math.imul(state,1664525)+1013904223) >>> 0;
            parameters[key] = values[random ? Math.floor(state / 4294967296 * values.length) : index % values.length];
            index = Math.floor(index / values.length);
        }
        const {verdict,checks} = await run({...scenario,parameters});
        cases.push({parameters,verdict,checks});
    }
    return {seed, cases, truncated:!random && count > budget};
}

// Integer monotonic boundary. Refuse ambiguous observations and verify
// the reduced witness a second time before calling it reproducible.
export async function discover(run, scenario, {field, low, high, budget = 64}) {
    if (![low,high,budget].every(Number.isSafeInteger) || low >= high || !Number.isSafeInteger(high-low) ||
        budget < 4 || budget > 10000 || !Object.hasOwn(scenario.parameters,field)) throw Error("Invalid search");
    const records = [];
    const sample = async (value, trace = scenario.trace) => {
        if (records.length >= budget) throw Error("Search budget exhausted");
        const parameters = {...scenario.parameters, [field]:value};
        const {verdict,checks} = await run({...scenario,parameters,trace});
        records.push({value,length:trace.length,verdict,checks});
        if (!["pass","fail"].includes(verdict)) throw Error("Indeterminate boundary observation");
        return checks.findIndex(c => c.verdict === "fail");
    };
    if (await sample(low) !== -1 || await sample(high) < 0) throw Error("Expected passing lower and failing upper bound");
    while (high-low > 1) {
        const mid = low + Math.floor((high-low)/2);
        if (await sample(mid) < 0) low = mid;
        else high = mid;
    }
    const failure = await sample(high);
    if (failure < 0) throw Error("Boundary did not reproduce");
    let trace = scenario.trace;
    for (let size = Math.floor(trace.length/2); size && records.length+1 < budget; size = Math.floor(size/2)) {
        for (let i=0; i+size<=trace.length && records.length+1 < budget;) {
            const reduced = trace.slice(0,i).concat(trace.slice(i+size));
            if (reduced.length && await sample(high,reduced) === failure) trace = reduced;
            else i += size;
        }
    }
    if (await sample(high,trace) !== failure) throw Error("Reduced failure did not reproduce");
    return {lastPass:low, firstFailure:high, records, reproduction:{...scenario,trace,
        parameters:{...scenario.parameters,[field]:high}}};
}

export function reportArtifacts(result, scenario) {
    const status = result.verdict;
    if (status === "skipped") return {
        markdown:"# Module replay\n\nSkipped",
        junit:'<testsuite name="Module" tests="1" skipped="1"><testcase name="replay"><skipped/></testcase></testsuite>'
    };
    const csv = ["tick,time_us,revision,outputs," + Object.keys(result.frames[0].results).join(","),
        ...result.frames.map(f=>[f.tick,f.timeUs,f.revision,f.outputs,...Object.values(f.results)].join(","))].join("\n");
    const issue = status === "pass" ? "" : status === "fail" ? '<failure message="assertion failed"/>' :
        '<error message="missing or inconclusive observation"/>';
    const junit = '<testsuite name="Module" tests="1"><testcase name="replay">'+issue+'</testcase></testsuite>';
    const markdown = ["# Module replay", "", "Verdict **"+status+"**", "",
        ...result.checks.map(c=>"- "+c.field+" = "+(c.value ?? "missing")+" ("+c.verdict+")")].join("\n");
    const vcd = captureVcd(result.frames.map(f=>f.outputs | (scenario.trace[f.tick].inputs ?? 0)),
        {clockHz:1000000,divisor256:128*scenario.periodUs,mask:255});
    return {csv,junit,markdown,vcd};
}
