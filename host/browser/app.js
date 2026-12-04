import { CortexProbe } from "./cortex-probe.js";

const get = id => document.getElementById(id);
const fields = ["info", "capabilities", "diagnostics"];
const supported = Boolean(navigator.serial);
let probe;
let busy = false;

function render(message) {
    get("status").textContent = message;
    get("connect").disabled = !supported || busy || Boolean(probe);
    get("refresh").disabled = busy || !probe;
    get("disconnect").disabled = busy || !probe;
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