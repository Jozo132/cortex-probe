import { CortexProbe, parseMacroV3, planModuleIO } from "./cortex-probe.js";

const get = id => document.getElementById(id);
const fields = ["info", "capabilities", "diagnostics"];
const supported = Boolean(navigator.serial);
let probe;
let busy = false;
let schema, active, pollTimer;
let routeSchema, routeConfig, routePlan, transaction;
const controls = new Map();

function render(message) {
    get("status").textContent = message;
    get("connect").disabled = !supported || busy || Boolean(probe);
    get("refresh").disabled = busy || !probe;
    get("disconnect").disabled = busy || !probe;
    get("module-plan-files").disabled = busy;
    get("module-plan").disabled = busy || !routeSchema?.endpoints.length || !routeConfig;
    get("module-route-controls").disabled = busy || !routeSchema || !routeConfig;
    if (!probe) {
        clearTimeout(pollTimer);
        active = schema = undefined;
    }
    const ready = probe && !busy;
    get("module-files").disabled = !ready || !!active;
    get("module-settings").disabled = !ready || !schema || !!active;
    const planMatches = !schema?.endpoints.length ||
        (routePlan?.module === schema?.name && routePlan?.manifestCrc === schema?.manifestCrc);
    const rewiringRequired = routePlan?.requiresRewiring === true;
    const rewiringConfirmed = get("module-rewiring-confirmed").checked;
    get("module-rewire-ack").hidden = !rewiringRequired;
    get("module-start").disabled = !ready || !schema || !!active || !planMatches ||
        (rewiringRequired && !rewiringConfirmed);
    if (!active) transaction = undefined;
    const pending = ["prepared","scheduled"].includes(transaction?.state);
    get("route-prepare").disabled = !ready || !active || !routePlan || !planMatches || pending || rewiringRequired;
    get("route-commit").disabled = !ready || !active || transaction?.state !== "prepared";
    get("route-cancel").disabled = !ready || !active || !pending;
    get("route-status").disabled = !ready || !active;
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
    if (next.abi !== 4) throw Error("Only ABI 4 Modules are supported");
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
function renderRouteControls() {
    const fieldset = get("module-route-controls");
    fieldset.replaceChildren();
    if (!routeSchema || !routeConfig) return;
    const channels = routeConfig.boardProfile?.channels;
    const bindings = routeConfig.bindings && typeof routeConfig.bindings === "object" ? routeConfig.bindings : {};
    for (const [index, endpoint] of routeSchema.endpoints.entries()) {
        const label = document.createElement("label");
        label.textContent = endpoint + " (" + routeSchema.endpointDirections[index] + ")";
        const select = document.createElement("select");
        select.dataset.endpoint = endpoint;
        const empty = document.createElement("option");
        empty.value = "";
        empty.textContent = "Select channel";
        select.append(empty);
        if (channels && typeof channels === "object" && !Array.isArray(channels)) {
            for (const [channelId, channel] of Object.entries(channels)) {
                const option = document.createElement("option");
                option.value = channelId;
                option.textContent = channel && Number.isInteger(channel.gpio)
                    ? `${channelId} (GPIO ${channel.gpio})${channel.reserved ? " · reserved" : ""}` : channelId;
                option.disabled = !channel?.exposed || channel.reserved;
                select.append(option);
            }
        }
        select.value = typeof bindings[endpoint] === "string" ? bindings[endpoint] : "";
        select.addEventListener("change", () => {
            routePlan = undefined;
            get("module-rewiring-confirmed").checked = false;
            get("module-route-plan").textContent = "Route changed. Plan again.";
            render();
        });
        label.append(select);
        fieldset.append(label);
    }
}
get("module-file").onchange = () => action(async () => {
    routeSchema = undefined;
    routePlan = undefined;
    get("module-rewiring-confirmed").checked = false;
    get("module-route-source").textContent = "No local Module selected";
    get("module-route-plan").textContent = "No route plan";
    renderRouteControls();
    const file = get("module-file").files[0];
    routeSchema = file ? parseMacroV3(new Uint8Array(await file.arrayBuffer())) : undefined;
    get("module-route-source").textContent = routeSchema
        ? `${routeSchema.name} · ${routeSchema.endpoints.length} logical endpoints` : "No local Module selected";
    renderRouteControls();
});
get("module-route-file").onchange = () => action(async () => {
    routeConfig = undefined;
    routePlan = undefined;
    get("module-rewiring-confirmed").checked = false;
    get("module-route-plan").textContent = "No route plan";
    renderRouteControls();
    const file = get("module-route-file").files[0];
    routeConfig = file ? JSON.parse(await file.text()) : undefined;
    renderRouteControls();
});
get("module-plan").onclick = () => action(async () => {
    get("module-rewiring-confirmed").checked = false;
    const selects = [...get("module-route-controls").querySelectorAll("select")];
    const bindings = Object.fromEntries(selects.map(select => [select.dataset.endpoint, select.value]));
    const selected = Object.values(bindings).filter(Boolean).length;
    if (selected && selected !== selects.length)
        throw Error("Select every endpoint or clear selections for automatic assignment");
    try {
        const routeCapabilities = active ? await probe.modules.routeCapabilities() : routeConfig.routeCapabilities;
        routePlan = planModuleIO(routeSchema,{...routeConfig,routeCapabilities,bindings:selected ? bindings : undefined});
    } catch (error) {
        routePlan = undefined;
        get("module-route-plan").textContent = error?.alternatives
            ? JSON.stringify({status:"host-plan-only",code:error.code,message:error.message,
                reasons:error.reasons,alternatives:error.alternatives},null,2)
            : error.message;
        throw error;
    }
    for (const route of routePlan.routes) {
        const select = selects.find(item => item.dataset.endpoint === route.endpoint);
        if (select) select.value = route.channel;
    }
    get("module-route-plan").textContent = JSON.stringify({status:"host-plan-only",...routePlan},null,2);
});
get("module-rewiring-confirmed").onchange = render;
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
    const options = {periodUs:get("module-period").valueAsNumber,
        iterations:get("module-limit").valueAsNumber, parameters:values(),renewMs:500};
    if (schema.endpoints.length) options.plan = routePlan;
    if (get("module-rewiring-confirmed").checked) options.confirmRewiring = true;
    active = await probe.modules.start(options,schema);
    void monitor(active);
});
const routeLog = value => {
    get("route-live").textContent = JSON.stringify(value,(_,v)=>typeof v==="bigint"?String(v):v,2);
};
get("route-prepare").onclick = () => action(async () => {
    transaction = await active.prepareRebind({plan:routePlan});
    routeLog({transaction,prepared:routePlan.routes});
});
get("route-commit").onclick = () => action(async () => {
    const raw = get("route-tick").value.trim();
    if (raw && !/^[0-9]+$/.test(raw)) throw Error("Enter an unsigned simulation tick");
    transaction = await active.commitRebind(transaction.token,{tick:BigInt(raw || "0")});
    routeLog(transaction);
});
get("route-cancel").onclick = () => action(async () => {
    transaction = await active.cancelRebind(transaction.token);
    routeLog(transaction);
});
get("route-status").onclick = () => action(async () => {
    const current = await active.routeStatus();
    try { transaction = await active.rebindStatus(); }
    catch (error) { if (error.status !== 5) throw error; }
    routeLog({current,transaction});
});
get("module-patch").onclick = () => action(()=>active.patch({values:values()}));
get("module-stop").onclick = () => action(async () => {
    const run = active;
    clearTimeout(pollTimer);
    display(await run.stopAndVerifyRelease());
    active = undefined;
    await probe.safety.release();
});
