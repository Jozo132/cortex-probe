import { resolvePinout } from "./pinout-resolver.js";

function record(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function gpioAvailable(capabilities, gpio) {
    return gpio < 32 && Boolean((capabilities.gpioMask >>> gpio) & 1);
}

function availableOnFixture(caps, channel, pad, direction) {
    const env = caps.environment;
    if (!env) return true;
    const mask = 1 << channel.gpio;
    return !!(mask & env.pinoutMask) && (direction !== "output" || (env.cooperative && !!(mask & env.outputMask))) &&
        (pad.position === undefined || env.pads[channel.gpio]===pad.position);
}

function planningError(message, code, reasons, alternatives) {
    return Object.assign(Error(message), {code, reasons:Object.freeze(reasons), alternatives});
}

function name(value, label) {
    if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(value))
        throw Error("Invalid " + label);
    return value;
}

function revision(value, label) {
    if (!Number.isSafeInteger(value) || value < 1) throw Error("Invalid " + label + " revision");
    return value;
}

function directions(value, label) {
    if (!Array.isArray(value) || !value.length || value.some(direction =>
        !["input", "output"].includes(direction)) || new Set(value).size !== value.length)
        throw Error("Invalid " + label + " directions");
    return value;
}

function routingCapabilities(value) {
    if (value === undefined) return {version:1,gpioMask:0x3ffff,maxPorts:8,digital:true};
    if (!record(value) || value.version !== 1 || !Number.isInteger(value.gpioMask) ||
        value.gpioMask < 0 || value.gpioMask > 0xffffffff || !Number.isInteger(value.maxPorts) ||
        value.maxPorts < 1 || value.maxPorts > 8 || typeof value.digital !== "boolean")
        throw Error("Invalid firmware route capabilities");
    if (!value.digital) throw Error("Firmware does not provide digital GPIO routing");
    return value;
}

function validateBoard(profile) {
    if (!record(profile) || profile.version !== 1) throw Error("Unsupported board profile version");
    name(profile.name, "board profile name");
    revision(profile.revision, "board profile");
    if (!record(profile.channels) || !Object.keys(profile.channels).length) throw Error("Invalid board channels");
    const gpios = new Set();
    for (const [channelId, channel] of Object.entries(profile.channels)) {
        name(channelId, "board channel");
        if (!record(channel) || !Number.isInteger(channel.gpio) || channel.gpio < 0 || channel.gpio > 31 ||
            typeof channel.exposed !== "boolean" || typeof channel.reserved !== "boolean")
            throw Error("Invalid board channel " + channelId);
        directions(channel.directions, "board channel " + channelId);
        if (gpios.has(channel.gpio)) throw Error("Duplicate board GPIO " + channel.gpio);
        gpios.add(channel.gpio);
    }
}

function validateTarget(profile) {
    if (!record(profile) || profile.version !== 1) throw Error("Unsupported target profile version");
    name(profile.name, "target profile name");
    name(profile.identity, "target identity");
    name(profile.family, "target family");
    name(profile.package, "target package");
    revision(profile.revision, "target profile");
    if (!record(profile.pads) || !Object.keys(profile.pads).length) throw Error("Invalid target package pads");
    for (const [padId, pad] of Object.entries(profile.pads)) {
        name(padId, "target package pad");
        if (!record(pad)) throw Error("Invalid target pad " + padId);
        if (pad.position!==undefined && (!Number.isInteger(pad.position) || pad.position<1 || pad.position>65535))
            throw Error("Invalid target package position");
        directions(pad.directions, "target pad " + padId);
    }
}

function validateFixture(fixture, board, target) {
    if (!record(fixture) || fixture.version !== 1) throw Error("Unsupported fixture version");
    name(fixture.name, "fixture name");
    revision(fixture.revision, "fixture");
    if (fixture.board !== board.name || fixture.target !== target.name)
        throw Error("Fixture profile identity mismatch");
    if (!record(fixture.connections)) throw Error("Invalid fixture connections");
    for (const [channelId, connection] of Object.entries(fixture.connections)) {
        if (!Object.hasOwn(board.channels, channelId)) throw Error("Unknown fixture channel " + channelId);
        if (connection === null) continue;
        if (!record(connection) || typeof connection.targetPad !== "string" ||
            typeof connection.fixed !== "boolean" || typeof connection.inverted !== "boolean")
            throw Error("Invalid fixture connection " + channelId);
        if (!Object.hasOwn(target.pads, connection.targetPad))
            throw Error("Unknown target package pad " + connection.targetPad);
    }
}

function electrical(channel, pad, connection, required) {
    const values = [channel.voltageMv,pad.voltageMv,connection.voltageMv];
    if (values.every(v=>v===undefined) && !required) return true;
    return values.every(v=>Number.isSafeInteger(v) && v>0 && v===values[0]) &&
        (connection.seriesOhms===undefined || (Number.isSafeInteger(connection.seriesOhms) && connection.seriesOhms>=0));
}

function targetResolver(schema, target, fixture, options) {
    if (!options.targetSignals) return () => null;
    const entries = Object.entries(options.targetSignals);
    if (!entries.length || entries.some(([endpoint])=>!schema.endpoints.includes(endpoint)))
        throw Error("Invalid target signal endpoints");
    const result = resolvePinout(options.catalogue,{device:target.identity,packageName:target.package,
        configuration:options.configuration,signals:entries.map(([,signal])=>signal)});
    if (result.family.toLowerCase()!==target.family.toLowerCase()) throw Error("Catalogue family mismatch");
    return assignment => {
        const match = result.solutions.find(solution=>entries.every(([endpoint],i)=>{
            const connection = fixture.connections[assignment[endpoint]];
            if (!connection) return false;
            const pad = target.pads[connection.targetPad];
            const route = solution.routes[i];
            return route.pad===connection.targetPad && pad.position!==undefined &&
                String(pad.position)===route.position;
        }));
        if (!match) return result.truncated ? "Target catalogue search truncated" :
            "No compatible target signal and package assignment";
        return Object.freeze({configuration:Object.freeze({...match.configuration}),
            signals:Object.freeze(Object.fromEntries(entries.map(([endpoint],i)=>[endpoint,match.routes[i].signal])))});
    };
}

function autoBindings(schema, board, target, fixture, capabilities, assignmentValidator, search) {
    const {fixed,preferred,excluded,resolveTarget,requireElectrical,maxSearchNodes,accept} = search;
    const channelIds = Object.keys(board.channels).sort();
    const candidates = schema.endpoints.map((endpoint, index) => {
        const direction = schema.endpointDirections[index];
        return channelIds.flatMap(channelId => {
            if (excluded.includes(channelId) || (Object.hasOwn(fixed,endpoint) && fixed[endpoint]!==channelId)) return [];
            const channel = board.channels[channelId];
            if (!channel.exposed || channel.reserved || !channel.directions.includes(direction) ||
                !gpioAvailable(capabilities, channel.gpio)) return [];
            const connection = fixture.connections[channelId];
            if (!connection || connection.inverted) return [];
            const targetPad = target.pads[connection.targetPad];
            const targetDirection = direction === "input" ? "output" : "input";
            if (!electrical(channel,targetPad,connection,requireElectrical)) return [];
            return targetPad.directions.includes(targetDirection) && availableOnFixture(capabilities,channel,targetPad,direction) ? [{channelId, targetPad: connection.targetPad}] : [];
        }).sort((left,right)=>{
            const rank = item => (item.channelId===preferred[endpoint] ? 0 : 2) +
                Number(!fixture.connections[item.channelId].fixed);
            return rank(left)-rank(right);
        });
    });
    const order = candidates.map((choices, index) => ({choices, index}))
        .sort((left, right) => left.choices.length - right.choices.length || left.index - right.index);
    const chosen = Array(schema.endpoints.length);
    const usedChannels = new Set(), usedPads = new Set();
    const rejected = new Set();
    const assignedBindings = () => Object.fromEntries(chosen.flatMap((channelId, index) =>
        channelId === undefined ? [] : [[schema.endpoints[index], board.channels[channelId].gpio]]));
    const validAssignment = complete => {
        if (!assignmentValidator) return true;
        const reason = assignmentValidator(assignedBindings(), complete);
        if (reason) rejected.add(reason);
        return !reason;
    };
    const routeAlternatives = Object.freeze(Object.fromEntries(schema.endpoints.map((endpoint,index) => [endpoint,
        Object.freeze(candidates[index].map(({channelId,targetPad}) => Object.freeze({channel:channelId,
            gpio:board.channels[channelId].gpio,targetPad})))
    ])));
    let nodes = 0, first;
    const assign = position => {
        if (++nodes>maxSearchNodes) throw planningError("Route search limit exceeded","SEARCH_LIMIT",[],routeAlternatives);
        if (position === order.length) {
            if (!validAssignment(true)) return false;
            const bindings = Object.fromEntries(schema.endpoints.map((endpoint,i)=>[endpoint,chosen[i]]));
            const target = resolveTarget(bindings);
            if (typeof target==="string") { rejected.add(target); return false; }
            first ??= bindings;
            return !accept || accept(bindings);
        }
        const {choices, index} = order[position];
        for (const choice of choices) {
            if (usedChannels.has(choice.channelId) || usedPads.has(choice.targetPad)) continue;
            usedChannels.add(choice.channelId);
            usedPads.add(choice.targetPad);
            chosen[index] = choice.channelId;
            if (validAssignment(false) && assign(position + 1)) return true;
            usedChannels.delete(choice.channelId);
            usedPads.delete(choice.targetPad);
            chosen[index] = undefined;
        }
        return false;
    };
    const empty = candidates.findIndex(choices => !choices.length);
    if (empty >= 0) {
        const reason = "No compatible board route for Module endpoint " + schema.endpoints[empty];
        throw planningError(reason,"NO_ENDPOINT_CANDIDATES",[reason],routeAlternatives);
    }
    if (!assign(0) && !first) {
        if (rejected.size) {
            const reasons = [...rejected].sort();
            throw planningError("No compatible automatic route: " + reasons[0],
                "NO_CONSTRAINT_COMPATIBLE_ASSIGNMENT",reasons,routeAlternatives);
        }
        const reason = "No unique board-channel and target-pad assignment exists";
        throw planningError(reason,"NO_UNIQUE_ASSIGNMENT",[reason],routeAlternatives);
    }
    return first;
}

export function resolveModuleIO(schema, {boardProfile, targetProfile, fixture, bindings, routeCapabilities,
    assignmentValidator, preferred={}, excluded=[], requireElectrical=false, maxSearchNodes=100000,
    accept, ...options} = {}) {
    const capabilities = routingCapabilities(routeCapabilities);
    validateBoard(boardProfile);
    validateTarget(targetProfile);
    validateFixture(fixture, boardProfile, targetProfile);
    if (schema?.abi !== 4 || !schema.name || !Number.isInteger(schema.manifestCrc) ||
        schema.manifestCrc < 0 || schema.manifestCrc > 0xffffffff ||
        !Array.isArray(schema.endpoints) || !Array.isArray(schema.endpointDirections) ||
        schema.endpoints.length !== schema.endpointDirections.length || !schema.endpoints.length)
        throw Error("Module has no routable ABI 4 ports");
    if (schema.endpoints.length > capabilities.maxPorts) throw Error("Module exceeds firmware logical port capacity");
    if (!record(preferred) || !Array.isArray(excluded) || !Number.isSafeInteger(maxSearchNodes) ||
        maxSearchNodes<1 || maxSearchNodes>1000000) throw Error("Invalid route search limits or preferences");
    for (const map of [bindings ?? {},preferred]) {
        if (!record(map) || Object.entries(map).some(([port,ch])=>!schema.endpoints.includes(port) ||
            !Object.hasOwn(boardProfile.channels,ch))) throw Error("Unknown endpoint or board channel");
    }
    if (excluded.some(ch=>!Object.hasOwn(boardProfile.channels,ch))) throw Error("Unknown excluded channel");
    const resolveTarget = targetResolver(schema,targetProfile,fixture,options);
    const autoPlanned = bindings===undefined || Object.keys(bindings).length<schema.endpoints.length;
    if (autoPlanned) bindings = autoBindings(schema, boardProfile, targetProfile, fixture, capabilities,
        assignmentValidator,{fixed:bindings??{},preferred,excluded,resolveTarget,requireElectrical,maxSearchNodes,accept});
    if (!record(bindings) || Object.keys(bindings).length !== schema.endpoints.length)
        throw Error("Bindings must name every Module endpoint");

    const usedChannels = new Set();
    const usedPads = new Set();
    const routes = schema.endpoints.map((endpoint, index) => {
        const direction = schema.endpointDirections[index];
        if (direction !== "input" && direction !== "output") throw Error("Invalid Module port direction");
        const channelId = bindings[endpoint];
        name(channelId, "bound board channel");
        if (excluded.includes(channelId)) throw Error("Excluded board channel "+channelId);
        if (usedChannels.has(channelId)) throw Error("Duplicate board channel binding " + channelId);
        usedChannels.add(channelId);
        const channel = boardProfile.channels[channelId];
        if (!channel) throw Error("Unknown board channel " + channelId);
        if (!channel.exposed || channel.reserved) throw Error("Board channel unavailable " + channelId);
        if (!channel.directions.includes(direction))
            throw Error("Board channel direction mismatch " + channelId);
        if (!gpioAvailable(capabilities, channel.gpio))
            throw Error("Physical GPIO " + channel.gpio + " is outside current ABI 4 firmware support (GPIO mask)");
        const connection = fixture.connections[channelId];
        if (!connection) throw Error("Fixture channel disconnected " + channelId);
        if (connection.inverted) throw Error("Signal inversion is not implemented");
        const targetPad = targetProfile.pads[connection.targetPad];
        const targetDirection = direction === "input" ? "output" : "input";
        if (!targetPad.directions.includes(targetDirection))
            throw Error("Target pad direction mismatch " + connection.targetPad);
        if (!electrical(channel,targetPad,connection,requireElectrical)) throw Error("Missing or incompatible voltage declarations");
        if (!availableOnFixture(capabilities,channel,targetPad,direction))
            throw Error("Route conflicts with active pinout, package position or receiver grant");
        if (usedPads.has(connection.targetPad)) throw Error("Duplicate target pad binding " + connection.targetPad);
        usedPads.add(connection.targetPad);
        return Object.freeze({endpoint, direction, channel: channelId, gpio: channel.gpio,
            targetPad: connection.targetPad, ...(targetPad.position ? {position:targetPad.position} : {}), fixed: connection.fixed});
    });

    const resolved = resolveTarget(bindings);
    if (typeof resolved==="string") throw Error(resolved);
    const gpioBindings = Object.freeze(Object.fromEntries(routes.map(route => [route.endpoint, route.gpio])));
    return Object.freeze({version: 1, module: schema.name, manifestCrc: schema.manifestCrc, autoPlanned,
        board: Object.freeze({name: boardProfile.name, revision: boardProfile.revision}),
        target: Object.freeze({name: targetProfile.name, identity: targetProfile.identity,
            family: targetProfile.family, package: targetProfile.package, revision: targetProfile.revision}),
        fixture: Object.freeze({name: fixture.name, revision: fixture.revision}),
        ...(capabilities.environment ? {environment:capabilities.environment} : {}),
        gpioBindings, routes: Object.freeze(routes), requiresRewiring: routes.some(route => !route.fixed),
        firmwareValidationRequired: true,
        ...(resolved ? {targetRouting:resolved} : {}),
        electricalValidation: routes.every(r=>boardProfile.channels[r.channel].voltageMv!==undefined)
            ? "declared-voltage-match" : "not-described-by-version-1-profiles"});
}

export function routePlanBindings(schema, plan) {
    if (!record(plan) || plan.version !== 1 || plan.module !== schema.name ||
        plan.manifestCrc !== schema.manifestCrc || !record(plan.gpioBindings) ||
        !Array.isArray(plan.routes) || plan.routes.length !== schema.endpoints.length ||
        typeof plan.requiresRewiring !== "boolean")
        throw Error("Route plan does not match the installed Module");
    const requiresRewiring = plan.routes.some((route,index) => !record(route) ||
        route.endpoint !== schema.endpoints[index] || route.gpio !== plan.gpioBindings[route.endpoint] ||
        typeof route.fixed !== "boolean" || !route.fixed);
    if (requiresRewiring !== plan.requiresRewiring)
        throw Error("Route plan has inconsistent fixture wiring metadata");
    return plan.gpioBindings;
}