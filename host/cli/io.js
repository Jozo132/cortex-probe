import { readFile } from "node:fs/promises";
import { parseMacroV3 } from "../src/macro-v3.js";
import { planModuleIO } from "../src/modules.js";

export async function ioCommand(action, args) {
    if (action !== "plan" || args.length !== 2)
        throw Error("Usage: cortex-probe io plan MODULE.module CONFIG.json");
    const [modulePath, configPath] = args;
    const [bytes, configText] = await Promise.all([readFile(modulePath), readFile(configPath, "utf8")]);
    const schema = parseMacroV3(bytes);
    const plan = planModuleIO(schema, JSON.parse(configText));
    console.log(JSON.stringify({status:"host-plan-only",...plan},null,2));
}