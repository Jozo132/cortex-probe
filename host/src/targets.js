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
        const observations = evidence.observations.filter(observation => object(observation) && observation.signal === signal);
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