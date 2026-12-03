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