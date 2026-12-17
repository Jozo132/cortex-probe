import { readFile } from "node:fs/promises";
import { crc32 } from "node:zlib";
import { SerialPort } from "serialport";
import { CortexProbe, listProbes } from "../src/index.js";

const [serial, file, ...args] = process.argv.slice(2);
if (!serial || args.length > 4 || args.some(arg => !/^(?:0x)?[0-9a-f]{1,8}$/i.test(arg))) {
    throw new Error("Usage: node host/cli/esp01-monitor.mjs PROBE_SERIAL [PAYLOAD.bin [A0 A1 A2 A3]] (hex arguments)");
}
const payload = file && await readFile(file);
if (payload && (!payload.length || payload.length > 1024 || payload.length % 4)) {
    throw new Error("Payload must contain 4–1024 bytes and be padded to a multiple of four");
}

const fixture = JSON.parse(await readFile(new URL("../../targets/esp8266-esp01/pinout.json", import.meta.url)));
const device = (await listProbes()).find(probe => probe.serial === serial);
if (!device?.tunnel) throw new Error("Probe tunnel was not found");
const probe = await CortexProbe.connect({ serial });
const port = new SerialPort({ path: device.tunnel, baudRate: fixture.bootCapture.baud, autoOpen: false });
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
function call(method, ...values) {
    return new Promise((resolve, reject) => port[method](...values, error => error ? reject(error) : resolve()));
}
let partial = "";
let lines = [];
port.on("data", bytes => {
    partial += bytes.toString("latin1");
    const received = partial.split("\n");
    partial = received.pop().slice(-4096);
    lines.push(...received.map(line => line.replace(/\r$/, "")));
    if (lines.length > 128) lines = lines.slice(-128);
});
let serialError;
port.on("error", error => { serialError = error; });

async function exchange(command, expected) {
    lines = [];
    await call("write", command + "\n");
    const deadline = Date.now() + 2500;
    let started = false;
    while (Date.now() < deadline) {
        if (serialError) throw serialError;
        for (const line of lines.splice(0)) {
            if (line === "RUN") started = true;
            if (line.startsWith("ERR ")) throw new Error(line);
            if (started && line === "ESP01-MON 1") throw new Error("Monitor rebooted while the payload was running");
            if (expected.test(line)) return line;
        }
        await wait(10);
    }
    throw new Error(started ? "Payload started but no result or reboot banner arrived" : "Monitor did not answer");
}

try {
    const current = await probe.system.getPinout();
    if (JSON.stringify(current) !== JSON.stringify(fixture.runtimePinout)) {
        await probe.system.setPinout(fixture.runtimePinout);
        await probe.system.setPinoutRoutes(fixture.runtimeRoutes);
    }
    await probe.safety.observe(10000);
    await call("open");
    await call("set", { dtr: true });
    await wait(100);
    console.log(await exchange("I", /^INFO 1 40107c00 [0-9a-f]{8}$/));
    if (payload) {
        const crc = crc32(payload).toString(16).padStart(8, "0");
        console.log(await exchange(`L ${crc} ${payload.toString("hex")}`, /^OK load$/));
        const values = Array.from({ length: 4 }, (_, i) =>
            (args[i] ?? "0").replace(/^0x/i, "").padStart(8, "0"));
        console.log(await exchange(`R ${values.join(" ")}`, /^OK [0-9a-f]{8} [0-9a-f]{8}$/));
    }
} finally {
    try { if (port.isOpen) await call("close"); }
    finally { await probe.close(); }
}
