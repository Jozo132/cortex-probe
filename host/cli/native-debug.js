import { readFile } from "node:fs/promises";
import { CortexProbe } from "../src/index.js";
import { imagePages } from "../src/debug/flash.js";
import { startGdbServer } from "../src/debug/rsp.js";
import { inspectDebugPolicy, openDebugTarget } from "../src/debug/target.js";

export async function nativeDebugCommand(options, command, imagePath) {
    if (!options.serial && !options.port) throw new Error("Select the probe with --serial or --port");
    const connect = () => CortexProbe.connect({ ...options, path: options.port });
    const withProbe = async operation => {
        const probe = await connect();
        try { return await operation(probe); }
        finally { await probe.close(); }
    };
    const autoSwap = options["auto-swap"] === true;
    if (command === "debug") {
        const policy = await withProbe(inspectDebugPolicy);
        if (policy.programmingOnly) throw new Error("N76E003 OCD halt, step, and register access are unavailable through the native ICP transport");
        const port = options["gdb-port"] === undefined ? 3333 : Number(options["gdb-port"]);
        const server = await startGdbServer(async () => {
            const probe = await connect();
            try {
                const target = await openDebugTarget(probe, { autoSwap });
                return {
                    target,
                    close: async () => {
                        try { await target.close(); }
                        finally { await probe.close(); }
                    }
                };
            } catch (error) {
                await probe.close();
                throw error;
            }
        }, { port, flash: options["allow-flash"] === true });
        console.log(`Native GDB server listening on 127.0.0.1:${server.port}`);
        let shutdown;
        const stop = new Promise(resolve => {
            shutdown = resolve;
            process.once("SIGINT", shutdown);
            process.once("SIGTERM", shutdown);
        });
        try { await stop; }
        finally {
            await server.close();
            process.off("SIGINT", shutdown);
            process.off("SIGTERM", shutdown);
        }
        return;
    }

    const image = imagePath && await readFile(imagePath);
    await withProbe(async probe => {
        const target = await openDebugTarget(probe, { autoSwap });
        try {
            if (command === "debug-info") {
                const isN76 = target.company !== undefined;
                const canQueryHalt = target.canDebug !== false && (!isN76 || (!target.locked && target.ocdEnabled));
                console.log(JSON.stringify({
                    target: target.id, part: `0x${target.part.toString(16)}`,
                    architecture: target.architecture,
                    ...(target.pinsSwapped ? { pinsSwapped: true } : {}),
                    ...(isN76 ? { programmingMode: "ICP", nativeOcd: target.canDebug !== false,
                        company: `0x${target.company.toString(16)}`,
                        configuration: target.configuration.toString("hex"), locked: target.locked, ocdEnabled: target.ocdEnabled } : {}),
                    ...(canQueryHalt ? { halted: await target.isHalted() } : {}),
                    memory: target.memoryMap
                }, null, 2));
                return;
            }
            if (command === "icp-config") {
                if (!target.configure) throw new Error("Select a Nuvoton ICP fixture");
                await target.configure(image);
                console.log(`Verified ${target.id} CONFIG ${image.toString("hex")} and released the target.`);
                return;
            }
            if (command === "icp-erase") {
                if (!target.eraseAll) throw new Error("Select a Nuvoton ICP fixture");
                await target.eraseAll();
                console.log(`Verified blank ${target.id} flash and CONFIG.`);
                return;
            }
            const region = options.region ?? "aprom";
            if (options.region !== undefined && !target.regions?.[region]) throw new Error("Unavailable flash region: " + region);
            const pages = imagePages(image, target.regions?.[region] ?? target.flash);
            const stop = new AbortController();
            const cancel = () => stop.abort();
            process.once("SIGINT", cancel);
            process.once("SIGTERM", cancel);
            try {
                if (target.canDebug !== false && target.id !== "n76e003") await target.halt();
                await target.program(pages, { signal: stop.signal });
                stop.signal.throwIfAborted();
                await target.reset();
            } finally {
                process.off("SIGINT", cancel);
                process.off("SIGTERM", cancel);
            }
            console.log(`Verified ${image.length} bytes on ${target.id} across ${pages.size} flash pages and reset the target.`);
        } finally { await target.close(); }
    });
}
