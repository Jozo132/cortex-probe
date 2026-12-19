import { Buffer } from "buffer";
import { EventEmitter } from "events";
import { planDevices } from "./module-devices.js";
import { parseMacroV3 } from "./macro-v3.js";
import { resolveModuleIO, routePlanBindings } from "./io-routing.js";

function word(value, min, max, name) {
    if (!Number.isInteger(value) || value < min || value > max) throw RangeError("Invalid " + name);
    return value;
}

function counter(value) {
    if (typeof value !== "bigint") word(value, 0, Number.MAX_SAFE_INTEGER, "counter");
    if (value < 0 || value > 0xffffffffffffffffn) throw RangeError("Counter outside uint64");
    return BigInt(value);
}

function fields(data, offset, schema, values) {
    if (Object.keys(values).length !== schema.parameters.length) throw Error("Incorrect parameter count");
    schema.parameters.forEach(({name, min, max}, i) => {
        if (!Object.hasOwn(values, name)) throw Error("Missing " + name);
        data.writeUInt32LE(word(values[name], min, max, name) >>> 0, offset + 4*i);
    });
}

export function planModule(schema, options) {
    const data = encodeModule(schema,options);
    validateModuleRoutes(schema, options.bindings ?? {}, options.routeCapabilities);
    return data;
}

function validateModuleRoutes(schema, bindings, caps) {
    if (schema.stream) {
        const outputs = schema.endpoints.filter((_,index)=>schema.endpointDirections[index]==="output");
        if (outputs.length !== 2 || (!caps?.splitPair && Math.abs(bindings[outputs[1]] - bindings[outputs[0]]) !== 1))
            throw Error("Stream outputs must use exactly two adjacent GPIOs");
    }
    planDevices(schema.devices ?? [],bindings);
}

function validateBudget(schema,bindings,options) {
    const {available={},requirements={}} = options;
    const resources = planDevices(schema.devices ?? [],bindings);
    for (const resource of resources) if (available.occupied?.includes(resource))
        throw Error("Resource occupied: "+resource);
    const outputs = schema.endpoints.filter((_,i)=>schema.endpointDirections[i]==="output");
    const inputs = schema.endpoints.length-outputs.length;
    const split = schema.stream && options.routeCapabilities?.splitPair &&
        bindings[outputs[1]]!==bindings[outputs[0]]+1;
    const capture = schema.edges && inputs>0;
    const needs = {dmaChannels:schema.stream?2+inputs:0,
        stateMachines:(schema.stream?1:0)+(capture?inputs:0),
        pioBlocks:schema.stream && capture && (split || inputs===4) ? 2 : Number(!!schema.stream || capture),
        timers:1};
    for (const [resource,count] of Object.entries(needs)) {
        if (available[resource]!==undefined && (!Number.isSafeInteger(available[resource]) || available[resource]<count))
            throw Error("Insufficient "+resource);
    }
    const resolutions = {captureTickNs:capture ? (schema.stream?250:4000) : undefined,
        minimumHoldNs:schema.stream?1000:undefined};
    for (const [kind,value] of Object.entries(requirements)) {
        if (!Object.hasOwn(resolutions,kind) || !Number.isFinite(value) || value<=0 ||
            resolutions[kind]===undefined || resolutions[kind]>value)
            throw Error("Unsupported timing requirement: "+kind);
    }
    if (schema.stream && options.routeCapabilities?.environment &&
        !options.routeCapabilities.environment.receiverConfigured) throw Error("Stream requires receiver policy");
    return Object.freeze(needs);
}

function partialModuleRouteError(schema, bindings, complete, options) {
    const caps=options.routeCapabilities;
    try {
        if (complete) {
            validateModuleRoutes(schema, bindings, caps);
            validateBudget(schema,bindings,options);
            return null;
        }
        if (schema.stream) {
            const outputs = schema.endpoints.filter((_,index)=>schema.endpointDirections[index]==="output");
            if (!caps?.splitPair && outputs.length === 2 && outputs.every(endpoint=>Object.hasOwn(bindings,endpoint)) &&
                Math.abs(bindings[outputs[1]] - bindings[outputs[0]]) !== 1)
                throw Error("Stream outputs must use adjacent GPIOs");
        }
        const ready = (schema.devices ?? []).filter(device => {
            const roles = device.kind === "uart" ? ["rx","tx"] : device.kind === "pwm" ? ["out"] :
                device.kind === "spi" ? ["rx","tx","clock",...(device.select === undefined ? [] : ["select"])] :
                device.kind === "spiPeripheral" ? ["rx","tx","clock","select"] : [];
            return roles.length && roles.every(role => Object.hasOwn(bindings,device[role]));
        });
        planDevices(ready,bindings);
        return null;
    } catch (error) {
        return error.message;
    }
}

export function planModuleIO(schema, options) {
    const resolved = resolveModuleIO(schema,{...options,
        assignmentValidator:(bindings,complete)=>partialModuleRouteError(schema,bindings,complete,options)});
    validateModuleRoutes(schema,resolved.gpioBindings,options.routeCapabilities);
    const plan = Object.freeze({...resolved,resources:validateBudget(schema,resolved.gpioBindings,options)});
    if (schema.stream) {
        const [a,b] = schema.endpoints.filter((_,i)=>schema.endpointDirections[i]==="output");
        const split = plan.gpioBindings[b] !== plan.gpioBindings[a]+1;
        const inputs = schema.endpoints.length-2;
        if (inputs>4) throw Error("Stream supports up to four capture inputs");
        return Object.freeze({...plan,stream:Object.freeze({
            backend:split ? (options.routeCapabilities?.splitPair ? "pio-set-side" : "legacy-reversed") : "pio-out",
            stateMachines:1+inputs,dmaChannels:2+inputs,outputWords:split && options.routeCapabilities?.splitPair ? 17 : 6,
            captureWords:inputs ? 26 : 0,minimumHoldNs:1000,captureTickNs:250
        })});
    }
    if (schema.devices?.length) return Object.freeze({...plan,
        deviceResources:Object.freeze(planDevices(schema.devices,plan.gpioBindings))});
    return plan;
}

export function findModuleRoutes(schema,options={}) {
    const limit=word(options.limit ?? 8,1,128,"route limit");
    const bindings=[];
    const first=planModuleIO(schema,{...options,accept:candidate=>bindings.push(candidate)>=limit});
    if (!bindings.length) return [first];
    return bindings.map(candidate=>planModuleIO(schema,{...options,bindings:candidate,accept:undefined}));
}

function parseRouteCapabilities(data) {
    if (data.length !== 24 || data.readUInt32LE(0) !== 1 || data.readUInt32LE(4) !== 24)
        throw Error("Invalid Module route capabilities");
    const features = data.readUInt32LE(16);
    const qualification = data.readUInt32LE(20);
    return {version:1,gpioMask:data.readUInt32LE(8),maxPorts:data.readUInt32LE(12),
        digital:Boolean(features & 1),warmRebind:Boolean(features & 2),
        ...(features & 4 ? {transactions:true} : {}),
        ...(features & 8 ? {splitPair:true} : {}),
        ...(features & 16 ? {idleStream:true} : {}),
        ...(features & 32 ? {captureMigration:true} : {}),
        ...(features & 64 ? {idleDevices:true} : {}),
        ...(features & 128 ? {environmentBinding:true} : {}),
        unitTested:Boolean(qualification & 1),siliconQualified:Boolean(qualification & 2)};
}

async function readRouteCapabilities(probe) {
    const caps = parseRouteCapabilities(await probe.request(0x66a));
    if (!caps.environmentBinding) return caps;
    const d = await probe.request(0x66e);
    const version = d.length >= 2 ? d.readUInt16LE(0) : 0;
    const wide = version === 2;
    const base = wide ? 24 : 20, header = wide ? 96 : 88;
    if ((version !== 1 && !wide) || d.length < header || d.length !== header + d.readUInt16LE(2))
        throw Error("Invalid route environment");
    const environment = Object.freeze({pinoutRevision:d.readUInt32LE(4),receiverRevision:d.readUInt32LE(8),
        build:d.readUInt32LE(12),pinoutMask:wide ? d.readUInt32LE(16) : d.readUInt16LE(16),
        outputMask:wide ? d.readUInt32LE(20) : d.readUInt16LE(18),
        swdio:d[base],swclk:d[base + 1],cooperative:!!d[base + 2],receiverConfigured:d.length>header,
        pads:Object.freeze(Array.from({length:wide ? 18 : 16},(_,i)=>d.readUInt16LE(base + 36 + 2*i))),
        snapshot:d.toString("hex")});
    return {...caps,environment};
}

function boundRequest(probe, command, data, environment) {
    if (!environment) return probe.request(command,data);
    const snapshot = Buffer.from(environment.snapshot,"hex");
    const packet = Buffer.alloc(2+snapshot.length+data.length);
    packet.writeUInt16LE(command);
    packet.set(snapshot,2);
    packet.set(data,2+snapshot.length);
    return probe.request(0x66f,packet);
}

function checkEnvironment(schema,bindings,caps,plan) {
    const env = caps.environment;
    if (plan?.environment && plan.environment.snapshot !== env?.snapshot)
        throw Error("Stale pinout or receiver configuration");
    if (!env) return;
    schema.endpoints.forEach((name,i)=>{
        const pin = bindings[name];
        if (!(env.pinoutMask & (1<<pin))) throw Error("Outside active pinout: "+name);
        const position = plan?.routes[i]?.position;
        if (position!==undefined && env.pads[pin]!==position) throw Error("Target package position mismatch: "+name);
        if (schema.endpointDirections[i]==="output" && (!env.cooperative || !(env.outputMask & (1<<pin)) ||
            (schema.stream && !env.receiverConfigured))) throw Error("No receiver grant for "+name);
    });
}

function validateFirmwareRoute(schema, bindings, capabilities, {warmRebind = false} = {}) {
    if (!capabilities.digital) throw Error("Connected firmware does not support digital GPIO routes");
    if (warmRebind && !capabilities.warmRebind)
        throw Error("Connected firmware does not support warm Module rebind");
    if (schema.endpoints.length > capabilities.maxPorts)
        throw Error("Route exceeds connected firmware logical port capacity");
    for (const endpoint of schema.endpoints) {
        const gpio = bindings[endpoint];
        if (!Number.isInteger(gpio) || gpio < 0 || gpio >= 32 ||
            !((capabilities.gpioMask >>> gpio) & 1))
            throw Error("Connected firmware does not advertise physical GPIO " + gpio);
    }
}

export function encodeModule(schema, {bindings = {}, parameters = {}, periodUs, durationUs = 0, iterations = 0,
    mode = "renewable", eventOnly = false}) {
    if (schema.abi !== 4 || !["renewable", "finite", "once"].includes(mode)) throw Error("Invalid Module or mode");
    if (mode === "once") iterations = 1;
    if (mode === "finite" && !durationUs && !iterations) throw Error("Missing finite bound");
    const pins = schema.endpoints.map(name => word(bindings[name], 0, 31, name));
    if (new Set(pins).size !== pins.length || Object.keys(bindings).length !== pins.length)
        throw Error("Conflicting or unknown pin binding");
    const offset = 12 + pins.length + 4 * schema.parameters.length;
    const data = Buffer.alloc(offset + 16);
    data.writeUInt32LE(word(periodUs, 1, 0xffffffff, "period"));
    data[4] = Number(Boolean(eventOnly));
    data[6] = pins.length;
    data[7] = schema.parameters.length;
    data.writeUInt32LE(schema.manifestCrc, 8);
    data.set(pins, 12);
    fields(data, 12 + pins.length, schema, parameters);
    data.writeBigUInt64LE(counter(durationUs), offset);
    data.writeBigUInt64LE(counter(iterations), offset + 8);
    return data;
}

class ModuleRun extends EventEmitter {
    constructor(probe, schema, id, options) {
        super();
        this.probe = probe;
        this.schema = schema;
        this.id = id;
        this.startOptions = {...options};
        this.values = {...options.parameters};
        this.bindings = {...(options.bindings ?? {})};
        this.routingPlan = options.routingPlan ?? null;
        this.revision = 0;
        this.routeRevision = 0;
        this.key = Buffer.alloc(4);
        this.key.writeUInt32LE(id);
        if (options.renewMs) this.renew(options.renewMs);
    }
    renew(ms) {
        this.timer = setTimeout(async () => {
            try {
                if ((await this.status()).state !== "running" || this.closed) return;
                await this.probe.safety.keepalive();
                if (!this.closed) this.renew(ms);
            } catch (error) { this.emit("renewalFailed", error); }
        }, ms);
    }
    status() { return this.probe.macros.poll(this.id); }
    async routeStatus() {
        const data = await this.probe.request(0x66b, this.key);
        const count = data.length >= 13 ? data[12] : 0;
        if (data.length !== 13 + count || data.readUInt32LE(0) !== 1 ||
            data.readUInt32LE(4) !== this.id || count !== this.schema.endpoints.length)
            throw Error("Invalid Module route status");
        const pins = [...data.subarray(13)];
        if (new Set(pins).size !== pins.length || pins.some(pin => pin > 31))
            throw Error("Invalid Module route mapping");
        this.routeRevision = data.readUInt32LE(8);
        this.bindings = Object.fromEntries(this.schema.endpoints.map((name,index) => [name,pins[index]]));
        this.routingPlan = null;
        return {runId:this.id,routeRevision:this.routeRevision,bindings:{...this.bindings}};
    }
    snapshot() { return this.probe.macros.resultsV3(this.id); }
    send(value) { return this.probe.macros.send(this.id, value); }
    async metrics() {
        const d = await this.probe.request(0x667, this.key);
        if (d.length !== 68) throw Error("Invalid Module metrics");
        return { tick: d.readBigUInt64LE(0), timeUs: d.readBigUInt64LE(8), busyUs: d.readBigUInt64LE(16),
            maxStepUs: d.readBigUInt64LE(24), maxJitterUs: d.readBigUInt64LE(32), appliedTick: d.readBigUInt64LE(40),
            appliedUs: d.readBigUInt64LE(48), revision: d.readUInt32LE(56), dropped: d.readUInt32LE(60), queued: d.readUInt32LE(64) };
    }
    async patch({values, tick = 0, timeUs = 0, revision = this.revision}) {
        const next = {...this.values, ...values};
        const d = Buffer.alloc(24 + this.schema.parameters.length * 4);
        d.set(this.key);
        d.writeUInt32LE(word(revision, 0, 0xffffffff, "revision"), 4);
        d.writeBigUInt64LE(counter(tick), 8);
        d.writeBigUInt64LE(counter(timeUs), 16);
        fields(d, 24, this.schema, next);
        await this.probe.request(0x665, d);
        this.values = next;
        this.revision = revision + 1;
        return this.revision;
    }
    async routeRequest(options, prepare) {
        if (this.closed) throw Error("Module run is closed");
        if (this.schema.devices?.length && this.schema.edges)
            throw Error("Combined peripheral and capture migration is unsupported");
        const routingPlan = options.plan ?? null;
        if (routingPlan?.requiresRewiring && options.confirmRewiring !== true)
            throw Error("Route plan requires rewiring; confirmRewiring must be true after fixture changes");
        const bindings = routingPlan ? routePlanBindings(this.schema, routingPlan) : options.bindings ?
            {...this.bindings,...options.bindings} : options;
        let caps;
        if (routingPlan || prepare || this.schema.stream || this.schema.edges || this.schema.devices?.length) {
            caps = await readRouteCapabilities(this.probe);
            if (this.schema.devices?.length && !caps.idleDevices)
                throw Error("Firmware lacks idle peripheral migration");
            if (this.schema.edges && !this.schema.stream && !caps.captureMigration)
                throw Error("Firmware lacks capture migration");
            if (this.schema.stream && !caps.idleStream) throw Error("Firmware lacks idle stream migration");
            validateFirmwareRoute(this.schema, bindings, caps, {warmRebind:true});
            checkEnvironment(this.schema,bindings,caps,routingPlan);
            if (prepare && !caps.transactions) throw Error("Firmware lacks route transactions");
        }
        const pins = this.schema.endpoints.map(name => word(bindings[name], 0, 31, name));
        if (new Set(pins).size !== pins.length || Object.keys(bindings).length !== pins.length)
            throw Error("Conflicting or unknown pin binding");
        validateModuleRoutes(this.schema, bindings,caps);
        const data = Buffer.alloc(9 + pins.length);
        data.set(this.key);
        data.writeUInt32LE(word(this.routeRevision, 0, 0xffffffff, "route revision"), 4);
        data[8] = pins.length;
        data.set(pins, 9);
        return {bindings:{...bindings},routingPlan,pins,data,environment:caps?.environment};
    }
    async prepareRebind(options) {
        const {data,environment} = await this.routeRequest(options,true);
        const packet = Buffer.alloc(data.length+1);
        packet.set(data);
        packet[data.length] = 1;
        return this.decodeTransaction(await boundRequest(this.probe,0x66c,packet,environment));
    }
    decodeTransaction(d, token = 0) {
        if (d.length !== 64 || !d.readUInt32LE(0) || (token && token !== d.readUInt32LE(0)))
            throw Error("Invalid route transaction reply");
        const state = [null,"prepared","scheduled","committed","cancelled","failed"][d.readUInt32LE(4)];
        if (!state) throw Error("Invalid route transaction state");
        const result = {token:d.readUInt32LE(0),state,error:d.readUInt32LE(8),previousRevision:d.readUInt32LE(12),
            requestedUs:d.readBigUInt64LE(16),boundaryUs:d.readBigUInt64LE(24)};
        if (state === "committed") Object.assign(result,{routeRevision:d.readUInt32LE(36),
            releasedAtUs:d.readBigUInt64LE(40),activatedAtUs:d.readBigUInt64LE(48),
            acquisitionGapUs:d.readBigUInt64LE(56)});
        return result;
    }
    async routeControl(token,op,{tick=0,atUs=0}={}) {
        const packet = Buffer.alloc(26);
        packet.set(this.key);
        packet.writeUInt32LE(word(token,op ? 1 : 0,0xffffffff,"transaction"),4);
        packet[8] = op;
        packet[9] = 1;
        if (tick && atUs) throw Error("Specify a tick or a probe timestamp");
        packet.writeBigUInt64LE(counter(tick),10);
        packet.writeBigUInt64LE(counter(atUs),18);
        const result = this.decodeTransaction(await this.probe.request(0x66d,packet),token);
        if (result.state === "committed" || result.state === "failed") await this.routeStatus();
        return result;
    }
    rebindStatus(token=0) { return this.routeControl(token,0); }
    commitRebind(token,options) { return this.routeControl(token,1,options); }
    cancelRebind(token) { return this.routeControl(token,2); }
    async findRoutes(options) {
        const routeCapabilities = await readRouteCapabilities(this.probe);
        const preferred = {...options.preferred};
        if (options.preserveExisting) {
            for (const [port,pin] of Object.entries(this.bindings)) {
                const channel = Object.entries(options.boardProfile.channels).find(([,v])=>v.gpio===pin);
                if (channel) preferred[port] ??= channel[0];
            }
        }
        return findModuleRoutes(this.schema,{...options,preferred,routeCapabilities});
    }
    async coldRebind(options) {
        if (this.closed) throw Error("Module run is closed");
        if (options.applyAtTick !== undefined || options.applyAtUs !== undefined)
            throw Error("Cold restart does not support a scheduled switch");
        const caps = await readRouteCapabilities(this.probe);
        const plan = options.plan;
        if (plan?.requiresRewiring && !options.confirmRewiring) throw Error("Route plan requires rewiring");
        const bindings = plan ? routePlanBindings(this.schema,plan) : {...this.bindings,...options.bindings};
        validateFirmwareRoute(this.schema,bindings,caps);
        checkEnvironment(this.schema,bindings,caps,plan);
        const next = {...this.startOptions,bindings,parameters:{...this.values},plan,
            confirmRewiring:options.confirmRewiring,routeCapabilities:caps};
        planModule(this.schema,next);
        await this.stopAndVerifyRelease();
        return modules(this.probe).start(next,this.schema);
    }
    async rebind(options = {}) {
        if (options.preserveState === false) return this.coldRebind(options);
        if (options.timePolicy !== undefined && options.timePolicy !== "freeze")
            throw Error("Only freeze time is supported by this backend");
        if (options.applyAtTick !== undefined || options.applyAtUs !== undefined) {
            const tick = counter(options.applyAtTick ?? 0), atUs = counter(options.applyAtUs ?? 0);
            if (tick && atUs) throw Error("Specify a tick or a probe timestamp");
            const tx = await this.prepareRebind(options);
            try { return await this.commitRebind(tx.token,{tick,atUs}); }
            catch (error) {
                const state = await this.rebindStatus(tx.token).catch(()=>null);
                if (state?.state === "prepared") await this.cancelRebind(tx.token);
                throw error;
            }
        }
        const {bindings,routingPlan,pins,data,environment} = await this.routeRequest(options,false);
        try {
            const reply = await boundRequest(this.probe,0x669,data,environment);
            if (reply.length !== 32 || reply.readUInt32LE(0) !== 1)
                throw Error("Invalid Module rebind result");
            const generation = reply.readUInt32LE(4);
            const unchanged = this.schema.endpoints.every((name, index) => this.bindings[name] === pins[index]);
            if (generation !== this.routeRevision + (unchanged ? 0 : 1))
                throw Error("Unexpected Module route generation");
            this.routeRevision = generation;
            this.bindings = {...bindings};
            this.routingPlan = routingPlan;
            return {routeRevision:generation, releasedAtUs:reply.readBigUInt64LE(8),
                activatedAtUs:reply.readBigUInt64LE(16), acquisitionGapUs:reply.readBigUInt64LE(24)};
        } catch (error) {
            try { await this.routeStatus(); } catch {}
            throw error;
        }
    }
    // Only one transaction can be queued in firmware. Submit the next
    // after observing application, never silently move a missed deadline.
    async sequence(steps, {timeoutMs = 30000, intervalMs = 10, signal} = {}) {
        word(timeoutMs, 1, 0x7fffffff, "timeout");
        word(intervalMs, 1, timeoutMs, "poll interval");
        const start = performance.now();
        const check = () => {
            signal?.throwIfAborted();
            if (this.closed || performance.now() - start >= timeoutMs)
                throw Error("Module sequence interrupted");
        };
        const applied = [];
        for (const step of steps) {
            check();
            const revision = await this.patch(step);
            for (;;) {
                check();
                const metrics = await this.metrics();
                if (metrics.revision === revision) {
                    applied.push({revision,tick:metrics.appliedTick,timeUs:metrics.appliedUs});
                    break;
                }
                if (metrics.revision > revision) throw Error("Module revision advanced unexpectedly");
                if ((await this.status()).state !== "running") {
                    if ((await this.metrics()).revision !== revision) throw Error("Module ended before patch");
                    continue;
                }
                await new Promise(resolve => setTimeout(resolve, intervalMs));
            }
        }
        return applied;
    }
    async drain() {
        const d = await this.probe.request(0x666, this.key);
        if (d.length < 4 || (d.length - 4) % 32) throw Error("Invalid Module events");
        const events = [];
        for (let i = 4; i < d.length; i += 32) {
            const event = {module: this.schema.name, run: this.id, sequence: d.readUInt32LE(i),
                revision: d.readUInt32LE(i+4), tick: d.readBigUInt64LE(i+8), timeUs: d.readBigUInt64LE(i+16),
                type: d.readUInt32LE(i+24), value: d.readUInt32LE(i+28)};
            const expected = this.nextSequence ?? 1;
            this.nextSequence = (event.sequence + 1) >>> 0;
            if (event.sequence !== expected)
                this.emit("gap", {expected,actual:event.sequence,missing:(event.sequence - expected) >>> 0});
            events.push(event);
            this.emit("event", event);
        }
        return {dropped: d.readUInt32LE(0), events};
    }
    async *events({signal, intervalMs = 20} = {}) {
        while (!signal?.aborted) {
            const active = (await this.status()).state === "running";
            const {events} = await this.drain();
            yield* events;
            if (!active && events.length < 31) return;
            await new Promise(resolve => setTimeout(resolve, intervalMs));
        }
    }
    async stopAndVerifyRelease() {
        this.closed = true;
        clearTimeout(this.timer);
        if ((await this.status()).state === "running") {
            try { await this.probe.macros.stop(this.id); }
            catch (e) { if ((await this.status()).state === "running") throw e; }
        }
        const status = await this.status();
        if (status.state === "running" || status.releaseFailed !== false) throw Error("Module release unverified");
        return status;
    }
}

export function modules(probe) {
    return {
        executionContract: {kind:"physical-module",direction:"routed-gpio",ownership:"firmware-lease",
            timing:"hardware-observed",sampledTrace:false},
        get storage() { return probe.bench; },
        list: probe.macros.list, inspect: probe.macros.inspect, remove: probe.macros.unload,
        plan: planModule, planIO: planModuleIO, findRoutes: findModuleRoutes, describe: probe.macros.describeV3,
        async capabilities() {
            const d = await probe.request(0x668);
            if (d.length !== 12 || d.readUInt32LE(0) !== 4) throw Error("Module ABI 4 unavailable");
            return {abi: 4, services: d.readUInt32LE(4), loadAddress: d.readUInt32LE(8)};
        },
        async routeCapabilities() {
            return readRouteCapabilities(probe);
        },
        async install(bytes) {
            const schema = parseMacroV3(bytes);
            const caps = await this.capabilities();
            if (schema.abi !== 4 || schema.loadAddress !== caps.loadAddress)
                throw Error("Rebuild for the current ABI 4 slot");
            const required = schema.devices.reduce((mask,d) =>
                mask | (d.kind === "uart" ? 16 : d.kind === "pwm" ? 32 : 64),
                3 | (schema.stream ? 128 : 0) | (schema.tunnel ? 4 : 0) | (schema.edges ? 8 : 0));
            if ((caps.services & required) !== required) throw Error("Required Module services unavailable");
            await probe.macros.load(bytes);
            return {schema, plan: options => planModuleIO(schema, options),
                start: options => this.start(options, schema)};
        },
        async start(options, schema) {
            schema ??= await this.describe();
            const routingPlan = options.plan ?? null;
            if (routingPlan?.requiresRewiring && options.confirmRewiring !== true)
                throw Error("Route plan requires rewiring; confirmRewiring must be true after fixture changes");
            const bindings = routingPlan ? routePlanBindings(schema, routingPlan) : options.bindings;
            const routeCapabilities = routingPlan || schema.stream ? await readRouteCapabilities(probe) : undefined;
            if (routeCapabilities) validateFirmwareRoute(schema, bindings, routeCapabilities);
            if (routeCapabilities) checkEnvironment(schema,bindings,routeCapabilities,routingPlan);
            const runOptions = routingPlan ? {...options, bindings, routingPlan} : options;
            if (options.renewMs !== undefined) word(options.renewMs, 0, 29999, "renewal interval");
            const d = await boundRequest(probe,0x662,planModule(schema, {...runOptions,routeCapabilities}),routeCapabilities?.environment);
            if (d.length !== 4 || !d.readUInt32LE(0)) throw Error("Invalid Module run");
            return new ModuleRun(probe, schema, d.readUInt32LE(0), runOptions);
        }
    };
}
