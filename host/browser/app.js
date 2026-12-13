import { CortexProbe } from "./cortex-probe.js";

const get = id => document.getElementById(id);
const fields = ["info", "capabilities", "diagnostics"];
const supported = Boolean(navigator.serial);
let probe;
let busy = false;
let schema, active, pollTimer;
const controls = new Map();

function render(message) {
    get("status").textContent = message;
    get("connect").disabled = !supported || busy || Boolean(probe);
    get("refresh").disabled = busy || !probe;
    get("disconnect").disabled = busy || !probe;
    if (!probe) {
        clearTimeout(pollTimer);
        active = schema = undefined;
    }
    const ready = probe && !busy;
    get("module-files").disabled = !ready || !!active;
    get("module-settings").disabled = get("module-start").disabled = !ready || !schema || !!active;
    get("module-params").disabled = !ready || !schema;
    get("module-patch").disabled = !ready || !active || !controls.size;
    get("module-stop").disabled = !ready || !active;
    if (!probe) for (const field of fields) get(field).textContent = "-";
}

async function action(work) {
    busy = true;
    render("Working...");
    let error;
    try {
        await work();
    } catch (cause) {
        error = cause;
    } finally {
        busy = false;
        render(error?.message ?? (probe ? "Connected" : "Disconnected"));
    }
}

async function refresh() {
    const current = probe;
    const results = await Promise.all(fields.map(field => current.system[field]()));
    if (probe === current) for (const [index, field] of fields.entries()) {
        get(field).textContent = JSON.stringify(results[index], null, 2);
    }
}

get("connect").onclick = () => action(async () => {
    const current = await CortexProbe.connect();
    probe = current;
    current.once("disconnect", error => {
        if (probe !== current) return;
        probe = undefined;
        render(error.message);
    });
    await refresh();
});
get("refresh").onclick = () => action(refresh);
get("disconnect").onclick = () => action(async () => {
    const current = probe;
    probe = undefined;
    await current.close();
});
render(supported ? "Disconnected" : "Web Serial unavailable in this browser or context");
function display(value) {
    get("module-log").textContent = JSON.stringify(value,(_,v)=>typeof v === "bigint" ? String(v) : v,2);
}
function selectModule(next) {
    controls.clear();
    get("module-params").replaceChildren();
    schema = undefined;
    get("module-title").textContent = next ? next.name + " · version " + next.version : "Empty slot";
    if (!next) return;
    display(next);
    if (next.abi !== 4 || next.endpoints.length) throw Error("Use the fixture SDK for physical bindings or legacy programs");
    schema = next;
    for (const f of schema.parameters) {
        const label = document.createElement("label");
        label.textContent = f.name + " (" + f.type + ")";
        const input = document.createElement("input");
        Object.assign(input,{type:"number",min:f.min,max:f.max,value:Math.max(f.min,Math.min(0,f.max)),required:true});
        controls.set(f.name,input);
        label.append(input);
        get("module-params").append(label);
    }
}
const values = () => Object.fromEntries([...controls].map(([key,input])=>[key,input.valueAsNumber]));
get("module-install").onclick = () => action(async () => {
    const file = get("module-file").files[0];
    if (!file) throw Error("Select a trusted .module package");
    await probe.safety.observe();
    selectModule((await probe.modules.install(new Uint8Array(await file.arrayBuffer()))).schema);
});
get("module-inspect").onclick = () => action(async () => {
    await probe.safety.observe();
    selectModule((await probe.modules.inspect()).module ? await probe.modules.describe() : undefined);
});
get("module-remove").onclick = () => action(async () => {
    await probe.safety.observe();
    await probe.modules.remove();
    selectModule();
});
async function monitor(run) {
    if (active !== run) return;
    try {
        const status = await run.status();
        const results = await run.snapshot();
        const metrics = await run.metrics();
        const {events} = await run.drain();
        if (active !== run) return;
        display({status,results,metrics,events:events.slice(-5)});
        if (status.state !== "running") {
            await run.stopAndVerifyRelease();
            if (active === run) { active = undefined; render("Run ended"); }
        } else pollTimer = setTimeout(()=>monitor(run),100);
    } catch (error) {
        if (active === run) render(error.message);
    }
}
get("module-start").onclick = () => action(async () => {
    await probe.safety.observe(5000);
    active = await probe.modules.start({periodUs:get("module-period").valueAsNumber,
        iterations:get("module-limit").valueAsNumber, parameters:values(),renewMs:500},schema);
    void monitor(active);
});
get("module-patch").onclick = () => action(()=>active.patch({values:values()}));
get("module-stop").onclick = () => action(async () => {
    const run = active;
    clearTimeout(pollTimer);
    display(await run.stopAndVerifyRelease());
    active = undefined;
    await probe.safety.release();
});
