import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { SerialPort } from "serialport";
import { CortexProbe, listProbes } from "../src/index.js";

const [serial, ssid, ...extra] = process.argv.slice(2);
if (!serial || !ssid || extra.length || process.stdin.isTTY) {
    throw new Error("Usage: node host/cli/esp01-wifi.mjs PROBE_SERIAL SSID < passphrase-file");
}
let password = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) {
    password += chunk;
    if (password.length > 66) throw new Error("Passphrase input is too long");
}
password = password.replace(/\r?\n$/, "");
assert.ok(Buffer.byteLength(ssid) <= 32 && !ssid.includes("\0"), "Invalid SSID");
assert.ok(Buffer.byteLength(password) >= 8 && Buffer.byteLength(password) <= 64 && !password.includes("\0"), "Invalid passphrase");

const fixture = JSON.parse(await readFile(new URL("../../targets/esp8266-esp01/pinout.json", import.meta.url)));
const device = (await listProbes()).find(candidate => candidate.serial === serial);
if (!device?.tunnel) throw new Error("Probe tunnel was not found");
const probe = await CortexProbe.connect({ serial });
const port = new SerialPort({ path: device.tunnel, baudRate: 115200, autoOpen: false });
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
function call(method, ...values) {
    return new Promise((resolve, reject) => port[method](...values, error => error ? reject(error) : resolve()));
}
let partial = "", lines = [], serialError;
port.on("data", bytes => {
    const pieces = (partial + bytes.toString("latin1")).split("\n");
    partial = pieces.pop().slice(-1024);
    lines.push(...pieces.map(line => line.replace(/\r$/, "")));
    if (lines.length > 512) lines = lines.slice(-512);
});
port.on("error", error => { serialError = error; });

async function exchange(command, marker, timeout, visit = () => {}) {
    await probe.safety.keepalive();
    lines = [];
    partial = "";
    await call("write", command + "\n");
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
        if (serialError) throw serialError;
        for (const line of lines.splice(0)) {
            if (line.startsWith("ERR ")) throw new Error(line);
            const match = marker.exec(line);
            if (match) return match;
            visit(line);
        }
        await wait(10);
    }
    throw new Error("Monitor response timed out");
}

try {
    const current = await probe.system.getPinout();
    if (JSON.stringify(current) !== JSON.stringify(fixture.runtimePinout)) {
        await probe.system.setPinout(fixture.runtimePinout);
        await probe.system.setPinoutRoutes(fixture.runtimeRoutes);
    }
    await probe.safety.observe(30000);
    await call("open");
    await call("set", { dtr: true });
    await wait(150);
    const aps = [];
    const [, count] = await exchange("W SCAN", /^OK scan (\d+)$/, 15000, line => {
        const match = /^AP (\d+) (-?\d+) (\d+) ([0-9a-f:]+) ([0-9a-f]*)$/i.exec(line);
        if (!match) return;
        const [, channel, rssi, auth, bssid, name] = match;
        aps.push({ ssid: Buffer.from(name, "hex").toString("utf8"), bssid, channel: Number(channel), rssi: Number(rssi), auth: Number(auth) });
    });
    assert.equal(aps.length, Number(count), "Incomplete AP list");
    console.log(JSON.stringify({ accessPoints: aps }, null, 2));
    const encode = value => Buffer.from(value).toString("hex");
    const [, station, gateway] = await exchange(`W JOIN ${encode(ssid)} ${encode(password)}`, /^OK join ([\d.]+) ([\d.]+)$/, 22000);
    console.log(JSON.stringify({ ssid, station, gateway }));
    const [, target, replies, lastMs] = await exchange("W PING", /^OK ping ([\d.]+) (\d+) (\d+)$/, 11000);
    assert.equal(target, gateway);
    console.log(JSON.stringify({ target, sent: 3, replies: Number(replies), lastMs: Number(lastMs) }));
} finally {
    try { if (port.isOpen) await call("close"); }
    finally { await probe.close(); }
}
