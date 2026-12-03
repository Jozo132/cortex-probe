// @ts-check
"use strict";

/** @param {{vid: string, pid: string, serial: string}[]} devices
 * @param {{serial: string, master?: string, tunnel?: string}[]} ports
 * @param {string} serial @param {{vid: string, pid: string}} application */
export function classifyProbe(devices, ports, serial, application) {
    if (!/^[0-9a-f]{16}$/i.test(serial)) throw new Error("A 16-digit probe serial is required");
    const matching = devices.filter(device => device.serial.toLowerCase() === serial.toLowerCase() &&
        ((device.vid === "2e8a" && device.pid === "000f") ||
         (device.vid === application.vid.toLowerCase() && device.pid === application.pid.toLowerCase())));
    if (matching.length > 1) throw new Error("Ambiguous USB identity for selected serial");
    if (!matching.length) return "disconnected";
    if (matching[0].vid === "2e8a" && matching[0].pid === "000f") return "rom";
    const interfaces = ports.filter(port => port.serial.toLowerCase() === serial.toLowerCase());
    return interfaces.length === 1 && interfaces[0].master && interfaces[0].tunnel ? "application" : "unresponsive";
}

/** @param {string} state @param {() => Promise<{product?: string}>} identify */
export async function classifyResponsiveProbe(state, identify) {
    if (state !== "application") return state;
    try { return (await identify()).product === "cortex-probe" ? "application" : "unresponsive"; }
    catch { return "unresponsive"; }
}

/** @param {Buffer} image @param {number} flashBytes */
export function validateUf2(image, flashBytes) {
    if (!image.length || image.length % 512 !== 0 || !Number.isSafeInteger(flashBytes) || flashBytes < 2097152) {
        throw new Error("Invalid UF2 image or flash size");
    }
    const count = image.length / 512;
    const numbers = new Set(), addresses = new Set();
    for (let offset = 0; offset < image.length; offset += 512) {
        const address = image.readUInt32LE(offset + 12), number = image.readUInt32LE(offset + 20);
        if (image.readUInt32LE(offset) !== 0x0a324655 || image.readUInt32LE(offset + 4) !== 0x9e5d5157 ||
            image.readUInt32LE(offset + 508) !== 0x0ab16f30 || image.readUInt32LE(offset + 8) !== 0x2000 ||
            image.readUInt32LE(offset + 16) !== 256 || image.readUInt32LE(offset + 24) !== count ||
            image.readUInt32LE(offset + 28) !== 0xe48bff59 || number >= count || numbers.has(number) ||
            address % 256 !== 0 || address < 0x10000000 || address + 256 > 0x10200000 ||
            address + 256 > 0x10000000 + flashBytes || addresses.has(address)) {
            throw new Error("Unsafe or malformed RP2350 UF2 block");
        }
        numbers.add(number);
        addresses.add(address);
    }
    return { blocks: count, minAddress: Math.min(...addresses), maxAddressExclusive: Math.max(...addresses) + 256 };
}

/** @param {{ detect: () => Promise<string>, enterRom: () => Promise<void>, inspect: () => Promise<void>,
 * buildAndTest: () => Promise<void>, backup: () => Promise<void>, flash: () => Promise<void>,
 * reboot: () => Promise<void>, verify: () => Promise<void>, promote: () => Promise<void> }} operations */
export async function executeInstall(operations) {
    const state = await operations.detect();
    if (state === "application") await operations.enterRom();
    else if (state !== "rom") throw new Error(`Selected probe is ${state}; installation stopped`);
    await operations.inspect();
    await operations.buildAndTest();
    await operations.backup();
    await operations.flash();
    await operations.reboot();
    await operations.verify();
    await operations.promote();
}