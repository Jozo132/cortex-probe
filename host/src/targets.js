// @ts-check
"use strict";

/** @param {unknown} value */
function object(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** @param {unknown} value */
function integer(value) {
    return Number.isSafeInteger(value) && /** @type {number} */ (value) >= 0;
}

/** @param {number} raw */
export function decodeStm32F1DebugId(raw) {
    if (!integer(raw) || raw > 0xffffffff) throw new RangeError("Expected an unsigned 32-bit debug ID");
    return { raw, deviceId: raw & 0xfff, revisionId: raw >>> 16,
        reservedBits: (raw >>> 12) & 0xf, authenticity: "unverified" };
}

/** @param {any} descriptor */
export function validateTargetDescriptor(descriptor) {
    if (!object(descriptor) || descriptor.schemaVersion !== 1 || typeof descriptor.id !== "string" || !descriptor.id ||
        !object(descriptor.silicon) || typeof descriptor.silicon.manufacturer !== "string" ||
        !descriptor.silicon.manufacturer || typeof descriptor.silicon.device !== "string" || !descriptor.silicon.device ||
        typeof descriptor.silicon.architecture !== "string" || !descriptor.silicon.architecture ||
        !object(descriptor.debug) || typeof descriptor.debug.transport !== "string" || !descriptor.debug.transport ||
        !Array.isArray(descriptor.memory) || !descriptor.memory.length) throw new Error("Invalid target descriptor");
    const names = new Set();
    /** @type {[number, number][]} */
    const ranges = [];
    for (const region of descriptor.memory) {
        if (!object(region) || typeof region.name !== "string" || !region.name || names.has(region.name) ||
            !integer(region.start) || !integer(region.size) || region.size === 0 ||
            region.start + region.size > 0x100000000 || !["flash", "ram", "rom", "peripheral"].includes(region.kind)) {
            throw new Error("Invalid target memory region");
        }
        if (ranges.some(([start, end]) => region.start < end && start < region.start + region.size)) {
            throw new Error("Overlapping target memory regions");
        }
        names.add(region.name);
        ranges.push([region.start, region.start + region.size]);
    }
    return structuredClone(descriptor);
}

/** @param {any} policy */
export function validateBoardPolicy(policy) {
    if (!object(policy) || policy.schemaVersion !== 1 || typeof policy.id !== "string" || !policy.id ||
        typeof policy.targetId !== "string" || !policy.targetId || !object(policy.electrical) ||
        policy.electrical.voltageSenseAvailable !== false || policy.electrical.isolationAvailable !== false ||
        policy.electrical.controlledPowerAvailable !== false || policy.electrical.logicVolts !== 3.3 ||
        policy.electrical.targetSupply !== "probe-3v3" || policy.electrical.sharedPowerSupply !== true ||
        policy.electrical.targetPoweredWhileProbeUsbPowered !== true || policy.electrical.independentPowerCycleAvailable !== false ||
        policy.electrical.targetResetWired !== true || policy.electrical.targetResetControlImplemented !== false ||
        !Array.isArray(policy.allowedOperations) || policy.allowedOperations.length !== 0 ||
        !object(policy.pins) || !Array.isArray(policy.protectedResources)) throw new Error("Invalid or unsafe board policy");
    return structuredClone(policy);
}

/** @param {any} policy @param {any} evidence */
export function assessPinoutEvidence(policy, evidence) {
    validateBoardPolicy(policy);
    const issues = [];
    /** @param {unknown} value */
    const text = value => typeof value === "string" && value.trim().length > 0;
    if (!object(evidence) || evidence.schemaVersion !== 1 || !["physical", "synthetic"].includes(evidence.source) ||
        !text(evidence.recordedAt) || evidence.profile !== policy.id ||
        !text(evidence.probeSerial) || !/^[0-9a-f]{64}$/i.test(evidence.probeFirmwareSha256 ?? "") ||
        !text(evidence.targetIdentity) || !text(evidence.targetFirmware) || !text(evidence.supplyConditions) ||
        !Array.isArray(evidence.observations)) throw new Error("Invalid pinout evidence metadata");
    const entries = Object.entries(policy.pins);
    const requiredSignals = [...Array.from({ length: 16 }, (_, index) => `D${index}`), "swdio", "swclk", "tdi", "tdo", "reset"];
    if (!entries.length || entries.some(([, pin]) => !object(pin) || !integer(pin.probe) || !text(pin.target)) ||
        entries.length !== requiredSignals.length || requiredSignals.some(signal => !Object.hasOwn(policy.pins, signal)) ||
        new Set(entries.map(([, pin]) => pin.probe)).size !== entries.length ||
        new Set(entries.map(([, pin]) => pin.target)).size !== entries.length) throw new Error("Invalid pin mapping");
    const signals = new Set(entries.map(([signal]) => signal));
    for (const observation of evidence.observations) {
        if (!object(observation) || !signals.has(observation.signal)) {
            issues.push("Unexpected or invalid signal observation");
        }
    }
    for (const [signal, pin] of entries) {
        const observations = /** @type {any[]} */ (evidence.observations).filter(observation => object(observation) && observation.signal === signal);
        const required = /^D(?:[0-9]|1[0-5])$/.test(signal) ? ["continuity", "low", "high"] : ["continuity", "functional"];
        for (const kind of required) {
            const matches = observations.filter(observation => observation.kind === kind);
            if (matches.length !== 1) {
                issues.push(`${signal}: expected one ${kind} observation`);
                continue;
            }
            const observation = matches[0];
            if (observation.probe !== pin.probe || observation.observedTarget !== pin.target || observation.result !== "pass" ||
                !text(observation.method) || !text(observation.stimulus) || !text(observation.targetState) ||
                !text(observation.raw)) issues.push(`${signal}: ${kind} observation failed or mismatched`);
        }
        if (observations.some(observation => !required.includes(observation.kind))) issues.push(`${signal}: unexpected observation kind`);
    }
    return { complete: issues.length === 0, issues };
}

/** @param {any} policy @param {any} walk */
export function assessPinWalk(policy, walk) {
    validateBoardPolicy(policy);
    if (!object(walk) || walk.schemaVersion !== 1 || !["physical", "synthetic"].includes(walk.source) ||
        walk.profile !== policy.id || !Array.isArray(walk.observations) ||
        (walk.idle !== undefined && !["floating", "driven"].includes(walk.idle))) throw new Error("Invalid pin-walk metadata");
    const floating = walk.idle === "floating";
    const driven = walk.idle === "driven";
    const pins = Array.from({ length: 16 }, (_, index) => {
        const signal = `D${index}`, pin = policy.pins[signal];
        const match = typeof pin?.target === "string" && /^P([AB])([0-9]|1[0-5])$/.exec(pin.target);
        if (!object(pin) || !integer(pin.probe) || !match) throw new Error("Invalid data-pin mapping");
        return { signal, probe: pin.probe, target: pin.target, port: /** @type {"A" | "B"} */ (match[1]), bit: Number(match[2]) };
    });
    if (new Set(pins.map(pin => pin.probe)).size !== 16 || new Set(pins.map(pin => pin.target)).size !== 16) {
        throw new Error("Invalid data-pin mapping");
    }
    const masks = { A: 0, B: 0 };
    for (const pin of pins) masks[pin.port] |= 1 << pin.bit;
    const issues = [];
    for (const observation of walk.observations) {
        if (!object(observation) || !pins.some(pin => pin.signal === observation.signal)) issues.push("Unexpected or invalid signal observation");
    }
    for (const pin of pins) {
        const matches = /** @type {any[]} */ (walk.observations).filter(observation => object(observation) && observation.signal === pin.signal);
        if (matches.length !== 1) {
            issues.push(`${pin.signal}: expected one low/high observation`);
            continue;
        }
        const observation = matches[0];
        /** @param {any} snapshot */
        const validSnapshot = snapshot => object(snapshot) && [snapshot.gpioA, snapshot.gpioB]
            .every(value => integer(value) && value <= 0xffff);
        if (observation.probe !== pin.probe || !validSnapshot(observation.low) || !validSnapshot(observation.high)) {
            issues.push(`${pin.signal}: invalid probe or GPIO snapshots`);
            continue;
        }
        const low = { A: observation.low.gpioA, B: observation.low.gpioB };
        const high = { A: observation.high.gpioA, B: observation.high.gpioB };
        const bit = 1 << pin.bit;
        if (driven) {
            const snapshots = [observation.low, observation.high];
            const channelBit = 1 << pins.indexOf(pin);
            if (snapshots.some(snapshot => snapshot.driveMask !== 0xffff || !integer(snapshot.driveValues) || snapshot.driveValues > 0xffff) ||
                (snapshots[0].driveValues & channelBit) || !(snapshots[1].driveValues & channelBit) ||
                (snapshots[0].driveValues ^ snapshots[1].driveValues) !== channelBit) {
                issues.push(`${pin.signal}: invalid fully driven patterns`);
                continue;
            }
            for (const snapshot of snapshots) {
                const expected = { A: 0, B: 0 };
                for (const [index, mapped] of pins.entries()) {
                    if (snapshot.driveValues & (1 << index)) expected[mapped.port] |= 1 << mapped.bit;
                }
                if ((snapshot.gpioA & masks.A) !== expected.A || (snapshot.gpioB & masks.B) !== expected.B) {
                    issues.push(`${pin.signal}: fully driven pattern mismatch`);
                    break;
                }
            }
            continue;
        }
        if ((low[pin.port] & bit) !== 0 || (high[pin.port] & bit) === 0 ||
            (!floating && (((low.A ^ high.A) & masks.A) !== (pin.port === "A" ? bit : 0) ||
            ((low.B ^ high.B) & masks.B) !== (pin.port === "B" ? bit : 0)))) {
            issues.push(`${pin.signal}: unexpected target input response`);
        }
    }
    if (floating) {
        const individualComplete = issues.length === 0;
        issues.push("Floating inputs do not establish cross-channel isolation");
        return { complete: false, individualComplete, crossChannelVerified: false, issues };
    }
    return { complete: issues.length === 0, issues };
}