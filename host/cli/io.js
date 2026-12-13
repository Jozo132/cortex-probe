import { readFile } from "node:fs/promises";
import { parseMacroV3 } from "../src/macro-v3.js";
import { planModuleIO, findModuleRoutes } from "../src/modules.js";

import { CortexProbe } from "../src/index.js";
import { setTimeout as delay } from "node:timers/promises";

async function live(action,args,serial) {
    if (!/^[0-9a-f]{16}$/i.test(serial ?? "") || args.length !== Number(action==="rebind"))
        throw Error("Specify --serial ID and a campaign JSON for rebind");
    const config = args.length ? JSON.parse(await readFile(args[0],"utf8")) : null;
    const probe = await CortexProbe.connect({serial});
    let run;
    try {
        await probe.safety.observe(5000);
        const routeCapabilities = await probe.modules.routeCapabilities();
        if (action==="capabilities") return routeCapabilities;
        const schema = await probe.modules.describe();
        if (schema.endpointDirections.includes("output"))
            throw Error("CLI routing campaigns require an observe-only Module");
        const plan = profile => {
            const route = planModuleIO(schema,{...profile,routeCapabilities});
            if (route.requiresRewiring) throw Error("Live campaigns require fixed wiring");
            return route;
        };
        const initial = plan(config.initial);
        const changes = config.changes.map(change=>({...change,plan:plan(change.profile)}));
        run = await probe.modules.start({...config.settings,plan:initial,renewMs:500},schema);
        const transitions = [];
        for (const change of changes) {
            const {token} = await run.prepareRebind({plan:change.plan});
            let result = await run.commitRebind(token,{tick:BigInt(change.tick ?? 0),atUs:BigInt(change.atUs ?? 0)});
            const deadline = Date.now()+30000;
            while (result.state==="scheduled") {
                if (Date.now()>=deadline) throw Error("Scheduled route timed out");
                await delay(10);
                result = await run.rebindStatus(token);
            }
            if (result.state!=="committed") throw Error("Route "+result.state+" status "+result.error);
            transitions.push({...result,bindings:run.bindings});
        }
        const release = await run.stopAndVerifyRelease();
        run = undefined;
        return {transitions,release};
    } finally {
        try { if (run) await run.stopAndVerifyRelease(); }
        finally { await probe.close(); }
    }
}

export async function ioCommand(action, args, {serial}={}) {
    if (action==="capabilities" || action==="rebind") {
        const report = await live(action,args,serial);
        console.log(JSON.stringify(report,(_,v)=>typeof v==="bigint"?String(v):v,2));
        return;
    }
    if (!["plan","alternatives"].includes(action) || args.length !== 2)
        throw Error("Usage: cortex-probe io plan MODULE.module CONFIG.json");
    const [modulePath, configPath] = args;
    const [bytes, configText] = await Promise.all([readFile(modulePath), readFile(configPath, "utf8")]);
    const schema = parseMacroV3(bytes);
    const config = JSON.parse(configText);
    if (action==="alternatives") return console.log(JSON.stringify({status:"host-plan-only",
        plans:findModuleRoutes(schema,config)},null,2));
    const plan = planModuleIO(schema, config);
    console.log(JSON.stringify({status:"host-plan-only",...plan},null,2));
}