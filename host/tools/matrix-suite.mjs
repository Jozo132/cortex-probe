import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { CortexProbe, executeMatrix, planMatrix } from "../src/index.js";

const [action, configPath, serialFlag, serial, ...extra] = process.argv.slice(2);
if (!configPath || !["plan", "run"].includes(action) || extra.length ||
    (action === "plan" && (serialFlag || serial)) || (action === "run" && (serialFlag !== "--serial" || !serial))) {
    throw new Error("Usage: node host/tools/matrix-suite.mjs plan CONFIG | run CONFIG --serial SERIAL");
}
const config = JSON.parse(await readFile(configPath, "utf8"));
const plan = planMatrix(config);
if (action === "plan") {
    console.log(JSON.stringify(plan, null, 2));
} else {
    const probe = await CortexProbe.connect({ serial });
    try {
        const report = await executeMatrix(probe, plan, async name => {
            const path = config.modules?.[name];
            if (typeof path !== "string" || !path) throw new Error(`Missing package path for module ${name}`);
            return readFile(resolve(dirname(resolve(configPath)), path));
        });
        console.log(JSON.stringify({ serial, ...report }, null, 2));
        if (report.cases.some(item => ["fail", "blocked", "unsupported", "inconclusive"].includes(item.outcome))) process.exitCode = 2;
    } finally {
        await probe.close();
    }
}