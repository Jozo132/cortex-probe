import { nextSeed } from "./gpio-af-generator.js";
import { parseMacroV3 } from "./macro-v3.js";

const integer = value => Number.isSafeInteger(value);
const named = value => typeof value === "string" && value.length > 0;
const record = value => value !== null && typeof value === "object" && !Array.isArray(value);
const requireValue = (condition, message) => { if (!condition) throw new RangeError(message); };

function validateChecks(checks) {
    requireValue(checks && typeof checks === "object" && !Array.isArray(checks), "Invalid result checks");
    for (const [name, check] of Object.entries(checks)) {
        requireValue(named(name) && check && typeof check === "object" && !Array.isArray(check), "Invalid result check");
        if (Object.hasOwn(check, "equals")) {
            requireValue(integer(check.equals) && Object.keys(check).length === 1, `Invalid exact check ${name}`);
        } else {
            requireValue(Number.isFinite(check.min) && Number.isFinite(check.max) && check.min <= check.max &&
                (check.uncertainty === null || (Number.isFinite(check.uncertainty) && check.uncertainty >= 0)),
            `Invalid measured check ${name}`);
        }
    }
}

export function assessMatrixResults(checks, results) {
    validateChecks(checks);
    let outcome = Object.keys(checks).length ? "pass" : "observed";
    const details = [];
    for (const [name, check] of Object.entries(checks)) {
        const value = results[name];
        requireValue(Number.isFinite(value), `Missing result ${name}`);
        let verdict;
        if (Object.hasOwn(check, "equals")) verdict = value === check.equals ? "pass" : "fail";
        else if (check.uncertainty === null) verdict = "inconclusive";
        else if (value + check.uncertainty < check.min || value - check.uncertainty > check.max) verdict = "fail";
        else if (value - check.uncertainty >= check.min && value + check.uncertainty <= check.max) verdict = "pass";
        else verdict = "inconclusive";
        if (verdict === "fail" || (verdict === "inconclusive" && outcome !== "fail")) outcome = verdict;
        details.push({ name, value, verdict });
    }
    return { outcome, details };
}

function domain(spec, name) {
    requireValue(record(spec), `Missing parameter domain ${name}`);
    if (Array.isArray(spec.values)) {
        requireValue(spec.values.length > 0 && spec.values.length <= 4096 &&
            spec.values.every(value => integer(value) && value >= -0x80000000 && value <= 0xffffffff), `Invalid values for ${name}`);
        return { count: spec.values.length, min: Math.min(...spec.values), max: Math.max(...spec.values), value: index => spec.values[index] };
    }
    const { min, max, step = 1 } = spec;
    requireValue(integer(min) && integer(max) && integer(step) && step > 0 && min <= max &&
        min >= -0x80000000 && max <= 0xffffffff && (max - min) % step === 0, `Invalid range for ${name}`);
    const count = (max - min) / step + 1;
    requireValue(count <= 0x100000000, `Range too large for ${name}`);
    return { count, min, max, value: index => min + index * step };
}

export function planMatrix(config) {
    requireValue(config?.version === 1 && integer(config.seed) && config.seed > 0 && config.seed <= 0xffffffff,
        "Matrix requires version 1 and a nonzero uint32 seed");
    requireValue(integer(config.iterations) && config.iterations >= 1 && config.iterations <= 4096, "Invalid iteration count");
    requireValue(named(config.fixtureId), "Missing fixture identity");
    requireValue(Array.isArray(config.pins) && config.pins.length > 0 && config.pins.length <= 16, "Invalid pins");
    const pins = new Map(), channels = new Set();
    for (const pin of config.pins) {
        requireValue(named(pin.id) && !pins.has(pin.id) && integer(pin.channel) && pin.channel >= 0 && pin.channel < 16 &&
            integer(pin.packagePin) && pin.packagePin > 0 && pin.packagePin <= 65535 &&
            !channels.has(pin.channel) && ["observe", "reconfigure", "reserved"].includes(pin.access), "Invalid or duplicate pin");
        pins.set(pin.id, pin);
        channels.add(pin.channel);
    }
    requireValue(Array.isArray(config.selectedPins) && config.selectedPins.length > 0 &&
        new Set(config.selectedPins).size === config.selectedPins.length && config.selectedPins.every(pin => pins.has(pin)),
    "Invalid selected pins");
    const selected = new Set(config.selectedPins);
    requireValue(Array.isArray(config.features) && config.features.length > 0 &&
        config.features.length * config.iterations <= 16384, "Invalid feature count");
    let state = config.seed >>> 0;
    const ids = new Set(), cases = [];
    for (const feature of config.features) {
        requireValue(record(feature), "Invalid feature");
        requireValue(named(feature.id) && !ids.has(feature.id) && named(feature.peripheral) && named(feature.module), "Invalid or duplicate feature");
        ids.add(feature.id);
        requireValue(record(feature.bindings), `Invalid bindings for ${feature.id}`);
        const bindings = Object.entries(feature.bindings ?? {});
        requireValue(bindings.length > 0 && bindings.every(([endpoint, pin]) => named(endpoint) && pins.has(pin)) &&
            new Set(bindings.map(([, pin]) => pin)).size === bindings.length, `Invalid bindings for ${feature.id}`);
        requireValue(Array.isArray(feature.changesPins ?? []), `Invalid changed pins for ${feature.id}`);
        const changes = feature.changesPins ?? [];
        requireValue(new Set(changes).size === changes.length && changes.every(pin => pins.has(pin)), `Invalid changed pins for ${feature.id}`);
        requireValue(record(feature.parameters ?? {}), `Invalid parameters for ${feature.id}`);
        const parameters = Object.entries(feature.parameters ?? {}).map(([name, spec]) => [name, domain(spec, name)]);
        requireValue(parameters.every(([name]) => named(name)), `Invalid parameter name for ${feature.id}`);
        const { hz, samples } = feature.capture ?? {};
        const rate = domain(integer(hz) ? { values: [hz] } : hz, "capture hz");
        const sampleCount = domain(integer(samples) ? { values: [samples] } : samples, "capture samples");
        requireValue(rate.min >= 10000 && rate.max <= 20000000 && sampleCount.min >= 1 && sampleCount.max <= 4096,
            `Invalid capture for ${feature.id}`);
        validateChecks(feature.checks ?? {});
        const targets = bindings.map(([, pin]) => pin);
        let blocked = null;
        if (!targets.some(pin => selected.has(pin))) blocked = "No selected pin belongs to this feature";
        else if (targets.some(pin => pins.get(pin).access === "reserved")) blocked = "A bound pin is reserved";
        else if (changes.some(pin => !selected.has(pin) || pins.get(pin).access !== "reconfigure"))
            blocked = "Target reconfiguration is not permitted on a selected pin";
        else if (changes.length) blocked = "Target reconfiguration adapter is not available";
        for (let iteration = 0; iteration < config.iterations; iteration++) {
            const values = [];
            const choose = range => {
                state = nextSeed(state);
                return iteration === 0 ? range.min : iteration === 1 ? range.max : range.value(state % range.count);
            };
            for (const [name, range] of parameters) {
                values.push([name, choose(range)]);
            }
            cases.push({ id: `${feature.id}:${iteration}`, feature: feature.id, peripheral: feature.peripheral,
                module: feature.module, iteration, seed: config.seed, bindings: Object.fromEntries(bindings.map(([name, pin]) => [name, pins.get(pin).channel])),
                pins: targets, parameters: Object.fromEntries(values),
                parameterLimits: Object.fromEntries(parameters.map(([name, range]) => [name, { min: range.min, max: range.max }])),
                capture: { hz: choose(rate), samples: choose(sampleCount) },
                captureLimits: { hz: { min: rate.min, max: rate.max }, samples: { min: sampleCount.min, max: sampleCount.max } },
                checks: feature.checks ?? {}, blocked });
        }
    }
    return { version: 1, fixtureId: config.fixtureId, seed: config.seed,
        pins: config.pins.map(({ id, channel, packagePin, access }) => ({ id, channel, packagePin, access })), cases };
}

export function summarizeMatrixTimings(cases) {
    const groups = new Map();
    for (const item of cases) {
        const row = groups.get(item.feature) ?? { feature: item.feature, peripheral: item.peripheral, cases: 0,
            executed: 0, polls: 0, totalMs: 0, keepaliveMs: 0, loadMs: 0, startMs: 0, waitMs: 0, resultsMs: 0, outcomes: {} };
        row.cases++;
        row.outcomes[item.outcome] = (row.outcomes[item.outcome] ?? 0) + 1;
        if (item.timing) {
            row.executed++;
            row.polls += item.polls ?? 0;
            for (const name of ["totalMs", "keepaliveMs", "loadMs", "startMs", "waitMs", "resultsMs"]) row[name] += item.timing[name] ?? 0;
        }
        groups.set(item.feature, row);
    }
    return [...groups.values()];
}

export function matrixPollDelay(capture, capability) {
    return capability === 1 ? Math.min(5, Math.max(1, Math.ceil(capture.samples * 250 / capture.hz))) : 5;
}

export async function executeMatrix(probe, plan, loadModule) {
    const results = plan.cases.filter(item => item.blocked).map(item => ({ ...item, outcome: "blocked", reason: item.blocked }));
    const report = () => {
        const byId = new Map(results.map(item => [item.id, item]));
        const cases = plan.cases.map(item => byId.get(item.id));
        return { version: 1, fixtureId: plan.fixtureId, seed: plan.seed, cases, timing: summarizeMatrixTimings(cases) };
    };
    let runnable = plan.cases.filter(item => !item.blocked);
    if (!runnable.length) return report();
    let leased = false, installed = false, active, currentModule, failure;
    try {
        let capabilities;
        try { capabilities = await probe.macros.capabilitiesV3(); }
        catch (error) {
            if (error?.status === 3) {
                results.push(...runnable.map(item => ({ ...item, outcome: "unsupported", reason: "Probe does not support ABI 3 modules" })));
                return report();
            }
            if (error?.status !== 4) throw error;
            await probe.safety.observe(15000);
            leased = true;
            capabilities = await probe.macros.capabilitiesV3();
        }
        if (!leased) {
            await probe.safety.observe(15000);
            leased = true;
        }
        const packages = new Map();
        let edgeInfo;
        for (const item of runnable) {
            if (!packages.has(item.module)) {
                const bytes = await loadModule(item.module);
                const schema = parseMacroV3(bytes);
                requireValue(bytes.length === new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(60, true) +
                    schema.codeBytes + schema.initialBytes, `Incomplete module ${item.module}`);
                requireValue(schema.loadAddress === capabilities.loadAddress, `Module ${item.module} uses a different load address`);
                packages.set(item.module, { bytes, schema });
            }
            const schema = packages.get(item.module).schema;
            if (schema.capability === 4 || schema.capability === 8 || !(capabilities.services & schema.capability)) {
                results.push({ ...item, outcome: "unsupported", reason: schema.capability === 4 || schema.capability === 8 ?
                    "Output modules are not supported by this suite" : "Probe does not support the requested module service" });
                continue;
            }
            requireValue(schema.endpoints.length === Object.keys(item.bindings).length &&
                schema.endpoints.every(name => Object.hasOwn(item.bindings, name)), `Endpoint mismatch for ${item.id}`);
            requireValue(schema.parameters.length === Object.keys(item.parameters).length && schema.parameters.every(field =>
                Object.hasOwn(item.parameters, field.name) && item.parameterLimits[field.name].min >= field.min &&
                item.parameterLimits[field.name].max <= field.max),
            `Parameter mismatch for ${item.id}`);
            requireValue(item.captureLimits.samples.max <= schema.maxSamples && (schema.capability !== 2 ||
                (item.captureLimits.hz.min === 1000000 && item.captureLimits.hz.max === 1000000)),
                `Capture outside module limits for ${item.id}`);
            requireValue(Object.keys(item.checks).every(name => schema.results.some(field => field.name === name)), `Unknown result in ${item.id}`);
            if (schema.capability === 2 && !edgeInfo) edgeInfo = await probe.macros.edgeInfoV3();
        }
        const unsupported = new Set(results.map(item => item.id));
        runnable = runnable.filter(item => !unsupported.has(item.id));
        if (!runnable.length) return report();
        const pinout = await probe.system.getPinout();
        const usedPins = new Set(runnable.flatMap(item => item.pins));
        requireValue(pinout && pinout.name === plan.fixtureId && plan.pins.filter(pin => usedPins.has(pin.id))
            .every(pin => pinout.pads[pin.channel] === pin.packagePin),
            "Active pinout does not match the declared fixture");
        const slot = await probe.macros.inspect();
        requireValue(!slot.module, "Macro slot is already occupied");
        for (const item of runnable) {
            const started = performance.now();
            const timing = { totalMs: 0, keepaliveMs: 0, loadMs: 0, startMs: 0, waitMs: 0, resultsMs: 0 };
            let before = performance.now();
            await probe.safety.keepalive();
            timing.keepaliveMs = performance.now() - before;
            if (currentModule !== item.module) {
                const before = performance.now();
                installed = true;
                await probe.macros.load(packages.get(item.module).bytes);
                const actual = await probe.macros.describeV3();
                requireValue(actual.manifestCrc === packages.get(item.module).schema.manifestCrc, "Loaded module manifest changed");
                timing.loadMs = performance.now() - before;
                currentModule = item.module;
            }
            before = performance.now();
            active = await probe.macros.startV3({ bindings: item.bindings, parameters: item.parameters, ...item.capture });
            timing.startMs = performance.now() - before;
            before = performance.now();
            const deadline = before + 2500;
            let status, polls = 0;
            const pollDelay = matrixPollDelay(item.capture, packages.get(item.module).schema.capability);
            do {
                status = await probe.macros.poll(active);
                polls++;
                if (status.state !== "running") break;
                if (performance.now() >= deadline) {
                    await probe.macros.stop(active);
                    active = undefined;
                    status = { state: "timeout", source: "host" };
                    break;
                }
                await new Promise(resolve => setTimeout(resolve, pollDelay));
            } while (true);
            timing.waitMs = performance.now() - before;
            const completed = status.state === "done" && status.samplesProcessed === item.capture.samples;
            let values = null, assessment = { outcome: "inconclusive", details: [] };
            if (completed) {
                before = performance.now();
                values = await probe.macros.resultsV3(active);
                timing.resultsMs = performance.now() - before;
                assessment = assessMatrixResults(item.checks, values);
            }
            active = undefined;
            timing.totalMs = performance.now() - started;
            const captureInfo = packages.get(item.module).schema.capability === 2 ? edgeInfo :
                { resolutionUs: 1000000 / item.capture.hz, measuredUncertaintyUs: null };
            results.push({ ...item, ...assessment, values, status, captureInfo, timing, polls });
        }
    } catch (error) {
        failure = error;
    } finally {
        const errors = [];
        if (active !== undefined) try { await probe.macros.stop(active); } catch (error) { errors.push(error); }
        if (installed) try { await probe.macros.unload(); } catch (error) { errors.push(error); }
        if (leased) try { await probe.safety.release(); } catch (error) { errors.push(error); }
        if (errors.length) throw new AggregateError(failure ? [failure, ...errors] : errors, "Matrix cleanup failed");
    }
    if (failure) throw failure;
    return report();
}