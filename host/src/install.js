// @ts-check
"use strict";

import { execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const flashLayout = JSON.parse(readFileSync(new URL("../../boards/rp2350-flash-layout.json", import.meta.url), "utf8"));
const { flashBase, applicationEnd, moduleEnd, eraseBytes } = flashLayout;

/** @param {string} command @param {string[]} args
 * @param {{cwd: string, capture?: boolean, timeoutMs: number}} options */
export function runInstallCommand(command, args, { cwd, capture, timeoutMs }) {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, { cwd,
            stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit" });
        let timedOut = false;
        const timeout = setTimeout(() => { timedOut = true; child.kill(); }, timeoutMs);
        child.once("exit", () => clearTimeout(timeout));
        /** @type {Buffer[]} */
        const chunks = [];
        let bytes = 0;
        child.stdout?.on("data", chunk => {
            bytes += chunk.length;
            if (bytes <= 1024 * 1024) chunks.push(chunk);
            else child.kill();
        });
        child.once("error", reject);
        child.once("close", (code, signal) => {
            clearTimeout(timeout);
            if (timedOut) reject(new Error(`${command} timed out after ${timeoutMs} ms`));
            else if (bytes > 1024 * 1024) reject(new Error(`${command} exceeded stdout buffer limit`));
            else if (code === 0) resolve(Buffer.concat(chunks).toString("utf8"));
            else reject(new Error(`${command} ${args.join(" ")} exited with ${signal ?? code}`));
        });
    });
}

/** @param {string} root @param {string | undefined} explicit @param {string | undefined} cache
 * @param {(path: string) => boolean} [supportsUsb] */
export function selectPicotool(root, explicit, cache, supportsUsb = path => {
    try { return execFileSync(path, ["help", "info"], { encoding: "utf8", timeout: 5000 }).includes("--ser <ser>"); }
    catch { return false; }
}) {
    if (explicit) return explicit;
    const shared = join(resolve(root, cache || "build-deps"), "picotool", "picotool");
    return supportsUsb(shared) ? shared : join(root, "build/picotool-usb/picotool");
}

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
    if (!image.length || image.length % 512 !== 0 || !Number.isSafeInteger(flashBytes) || flashBytes < moduleEnd - flashBase) {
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
            address % 256 !== 0 || address < flashBase ||
            Math.ceil((address + 256 - flashBase) / eraseBytes) * eraseBytes + flashBase > applicationEnd ||
            address + 256 > flashBase + flashBytes || addresses.has(address)) {
            throw new Error("Unsafe or malformed RP2350 UF2 block");
        }
        numbers.add(number);
        addresses.add(address);
    }
    return { blocks: count, minAddress: Math.min(...addresses), maxAddressExclusive: Math.max(...addresses) + 256 };
}

    /** @param {number} minAddress @param {number} maxAddressExclusive */
    export function uf2SectorSpan(minAddress, maxAddressExclusive) {
        return {
            start: Math.floor(minAddress / eraseBytes) * eraseBytes,
            end: Math.ceil(maxAddressExclusive / eraseBytes) * eraseBytes
        };
    }

/** @param {Buffer} image @param {Buffer} backup @param {number} [flashBytes] @param {number} [backupBase] */
export function preserveUf2Sectors(image, backup, flashBytes = backup.length, backupBase = flashBase) {
    validateUf2(image, flashBytes);
    if (!Number.isSafeInteger(backupBase) || backupBase < flashBase || (backupBase - flashBase) % eraseBytes ||
        backup.length % eraseBytes || backupBase + backup.length > flashBase + flashBytes) throw new Error("Invalid sector backup range");
    const sectors = new Set();
    for (let offset = 0; offset < image.length; offset += 512) {
        sectors.add(Math.floor((image.readUInt32LE(offset + 12) - flashBase) / eraseBytes) * eraseBytes);
    }
    const offsets = [...sectors].sort((first, second) => first - second);
    if (offsets.some(offset => flashBase + offset < backupBase || flashBase + offset + eraseBytes > backupBase + backup.length)) {
        throw new Error("Sector backup does not cover the image");
    }
    const pagesPerSector = eraseBytes / 256;
    const blocks = offsets.length * pagesPerSector;
    const output = Buffer.alloc(blocks * 512);
    const indices = new Map();
    for (let block = 0; block < blocks; block++) {
        const address = offsets[Math.floor(block / pagesPerSector)] + (block % pagesPerSector) * 256;
        const offset = block * 512;
        output.writeUInt32LE(0x0a324655, offset);
        output.writeUInt32LE(0x9e5d5157, offset + 4);
        output.writeUInt32LE(0x2000, offset + 8);
        output.writeUInt32LE(flashBase + address, offset + 12);
        output.writeUInt32LE(256, offset + 16);
        output.writeUInt32LE(block, offset + 20);
        output.writeUInt32LE(blocks, offset + 24);
        output.writeUInt32LE(0xe48bff59, offset + 28);
        const source = flashBase + address - backupBase;
        backup.copy(output, offset + 32, source, source + 256);
        output.writeUInt32LE(0x0ab16f30, offset + 508);
        indices.set(address, offset + 32);
    }
    for (let offset = 0; offset < image.length; offset += 512) {
        const address = image.readUInt32LE(offset + 12) - flashBase;
        image.copy(output, /** @type {number} */ (indices.get(address)), offset + 32, offset + 288);
    }
    return output;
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