// @ts-check
"use strict";

import { readdir, readFile, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

/** @param {string} path */
const attribute = async path => (await readFile(path, "utf8")).trim();

/** @param {string} [root] */
export async function listUsbDevices(root = "/sys/bus/usb/devices") {
    const devices = [];
    for (const name of await readdir(root)) {
        const path = join(root, name);
        try {
            const [vid, pid, serial] = await Promise.all([
                attribute(join(path, "idVendor")), attribute(join(path, "idProduct")), attribute(join(path, "serial"))
            ]);
            devices.push({ vid: vid.toLowerCase(), pid: pid.toLowerCase(), serial });
        } catch (error) {
            const code = /** @type {NodeJS.ErrnoException} */ (error).code;
            if (code !== "ENOENT" && code !== "ENOTDIR" && code !== "ENODEV") throw error;
        }
    }
    return devices;
}

/** @param {string} serial */
export async function waitForBootsel(serial) {
    const root = "/sys/bus/usb/devices";
    const deadline = performance.now() + 5000;
    do {
        for (const name of await readdir(root)) {
            const path = join(root, name);
            try {
                if (await attribute(join(path, "idVendor")) === "2e8a" &&
                    await attribute(join(path, "idProduct")) === "000f" &&
                    (await attribute(join(path, "serial"))).toLowerCase() === serial.toLowerCase()) return true;
            } catch (error) {
                const code = /** @type {NodeJS.ErrnoException} */ (error).code;
                if (code !== "ENOENT" && code !== "ENOTDIR" && code !== "ENODEV") throw error;
            }
        }
        await delay(100);
    } while (performance.now() < deadline);
    return false;
}

/** @param {{vid?: string, pid?: string}} [options] */
export async function listProbes({ vid = "1209", pid = "0001" } = {}) {
    if (process.platform !== "linux") throw new Error("USB interface discovery currently requires Linux; use --port elsewhere");
    const { SerialPort } = await import("serialport");
    /** @type {Map<string, {serial: string, master?: string, tunnel?: string}>} */
    const devices = new Map();
    for (const { path } of await SerialPort.list()) {
        try {
            let iface = await realpath(join("/sys/class/tty", basename(path), "device"));
            if (basename(iface) === basename(path)) iface = dirname(iface);
            const usb = dirname(iface);
            const [number, vendor, product, serial, name] = await Promise.all([
                attribute(join(iface, "bInterfaceNumber")), attribute(join(usb, "idVendor")),
                attribute(join(usb, "idProduct")), attribute(join(usb, "serial")),
                attribute(join(usb, "product"))
            ]);
            if (vendor !== vid.toLowerCase() || product !== pid.toLowerCase() || !serial ||
                name !== "Cortex-probe CMSIS-DAP" || (number !== "00" && number !== "02")) continue;
            const device = devices.get(usb) ?? { serial };
            device[number === "00" ? "master" : "tunnel"] = path;
            devices.set(usb, device);
        } catch (error) {
            const code = /** @type {NodeJS.ErrnoException} */ (error).code;
            if (code !== "ENOENT" && code !== "ENOTDIR" && code !== "ENODEV") throw error;
        }
    }
    return [...devices.values()];
}

/** @param {string} path @returns {Promise<import('./index.js').Transport>} */
export async function openSerial(path) {
    const { SerialPort } = await import("serialport");
    const port = new SerialPort({ path, baudRate: 115200, autoOpen: false, lock: true });
    /** @type {(error?: Error) => void} */
    let disconnected = () => {};
    port.on("error", error => disconnected(error));
    port.on("close", error => disconnected(error ?? undefined));
    /** @param {(done: (error?: Error | null) => void) => void} start */
    const operation = start => new Promise(/** @param {(value: void) => void} resolve */ (resolve, reject) => {
        start(error => error ? reject(error) : resolve());
    });
    try {
        await operation(done => port.open(done));
        await operation(done => port.set({ dtr: true, rts: false }, done));
    } catch (error) {
        if (port.isOpen) await operation(done => port.close(done)).catch(() => {});
        throw error;
    }
    return {
        write: data => operation(done => port.write(Buffer.from(data), done)),
        onData: handler => { port.on("data", handler); },
        onDisconnect: handler => { disconnected = handler; },
        close: async () => {
            if (port.isOpen) await operation(done => port.close(done));
        }
    };
}