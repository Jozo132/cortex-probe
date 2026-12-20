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
    if (command === "debug") {
        await withProbe(inspectDebugPolicy);
        const port = options["gdb-port"] === undefined ? 3333 : Number(options["gdb-port"]);
        const server = await startGdbServer(async () => {
            const probe = await connect();
            try {
                const target = await openDebugTarget(probe);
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
        const target = await openDebugTarget(probe);
        try {
            if (command === "debug-info") {
                console.log(JSON.stringify({
                    target: target.id, part: `0x${target.part.toString(16)}`,
                    architecture: target.architecture, halted: await target.isHalted(),
                    memory: target.memoryMap
                }, null, 2));
                return;
            }
            const pages = imagePages(image, target.flash);
            const stop = new AbortController();
            const cancel = () => stop.abort();
            process.once("SIGINT", cancel);
            process.once("SIGTERM", cancel);
            try {
                await target.halt();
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
