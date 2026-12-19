// @ts-check

import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { CortexProbe, listProbes } from "../src/index.js";

const CH32V003_FLASH_BYTES = 16 * 1024;

/** @param {{serial?: string, port?: string, vid?: string, pid?: string, minichlink?: string}} options
 * @param {string} command @param {string | undefined} image */
export async function wchCommand(options, command, image) {
    if (!options.serial && !options.port) throw new Error("Select the probe with --serial or --port");
    const path = options.port ? await realpath(options.port) : undefined;
    const matches = (await listProbes(options)).filter(probe => probe.master && probe.tunnel &&
        (!path || probe.master === path) && (!options.serial || probe.serial.toLowerCase() === options.serial.toLowerCase()));
    if (matches.length !== 1) throw new Error("Expected one identified probe with Master and Tunnel ports");
    const { master, tunnel } = matches[0];
    if (!master || !tunnel) throw new Error("Probe USB interfaces disappeared during selection");
    const bytes = image === undefined ? undefined : await readFile(image);
    if (bytes && (!bytes.length || bytes.length > CH32V003_FLASH_BYTES)) {
        throw new Error("CH32V003 firmware binary must contain 1–16384 bytes");
    }
    const probe = await CortexProbe.connect({ ...options, path: master });
    let checkOverTunnel = false;
    try {
        const capabilities = await probe.system.capabilities();
        if (!capabilities.wchSwioArdulink) {
            throw new Error("Select a WCH SWIO fixture policy with the Ardulink interface enabled");
        }
        if (bytes && capabilities.wchSwio) {
            await probe.swio.begin();
            try {
                const part = await probe.swio.read(0x7f);
                if (part >>> 20 !== 0x003) throw new Error("The program command requires a CH32V003 target");
            } finally {
                await probe.safety.release();
            }
        } else checkOverTunnel = Boolean(bytes);
    } finally {
        await probe.close();
    }

    const cached = fileURLToPath(new URL("../../build-deps/minichlink/minichlink", import.meta.url));
    const executable = options.minichlink ?? (existsSync(cached) ? cached : "minichlink");
    const portArgs = ["-C", "ardulink", "-c", tunnel];
    if (checkOverTunnel) {
        const { stdout, stderr } = await promisify(execFile)(executable, [...portArgs, "-i"], { timeout: 5000 });
        if (!/\bDetected CH32V003\b/.test(stdout + stderr)) {
            throw new Error("The program command requires a CH32V003 target");
        }
    }
    /** @param {string[]} args */
    const minichlink = args => new Promise((resolve, reject) => {
        const child = spawn(executable, [...portArgs, ...args], { stdio: "inherit" });
        child.once("error", reject);
        child.once("exit", (code, signal) => {
            if (code === 0) resolve(undefined);
            else reject(new Error(`minichlink exited with ${signal ?? code}`));
        });
    });

    if (command === "debug") return minichlink(["-G"]);
    if (!bytes) throw new Error("Provide a raw CH32V003 firmware binary");
    const scratch = await mkdtemp(join(tmpdir(), "cortex-probe-wch-"));
    try {
        const input = join(scratch, "image.bin");
        const readback = join(scratch, "readback.bin");
        await writeFile(input, bytes);
        await minichlink(["-w", input, "0x08000000", "-r", readback, "0x08000000", String(bytes.length)]);
        if (!(await readFile(readback)).equals(bytes)) throw new Error("CH32V003 flash readback differs from the firmware image");
        await minichlink(["-b"]);
        console.log(`Verified ${bytes.length} CH32V003 flash bytes and rebooted the target.`);
    } finally {
        await rm(scratch, { recursive: true, force: true });
    }
}
