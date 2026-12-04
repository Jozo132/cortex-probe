import { copyFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const output = new URL("../dist/", import.meta.url);
await build({
    entryPoints: [fileURLToPath(new URL("../src/browser.js", import.meta.url))],
    outfile: fileURLToPath(new URL("cortex-probe.js", output)),
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2022"
});
await Promise.all(["index.html", "app.js"].map(file =>
    copyFile(new URL(file, import.meta.url), new URL(file, output))));
await copyFile(new URL("../../LICENSE", import.meta.url), new URL("LICENSE", output));