import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { crc32 } from "node:zlib";
import { SerialPort } from "serialport";
import { CortexProbe, listProbes } from "../src/index.js";

const [serial, file, option, ...extra] = process.argv.slice(2);
if (!serial || !file || extra.length || (option && option !== "--load-only")) {
    throw new Error("Usage: node host/cli/esp01-monitor-qualify.mjs PROBE_SERIAL MONITOR.bin [--load-only]");
}
const image = await readFile(file);
const entry = image.readUInt32LE(4);
const segments = [];
let offset = 8, checksum = 0xef;
assert.equal(image[0], 0xe9);
assert.ok(image[1] > 0 && image[1] <= 8);
for (let i = 0; i < image[1]; ++i) {
    const address = image.readUInt32LE(offset);
    const size = image.readUInt32LE(offset + 4);
    offset += 8;
    const end = address + size;
    assert.ok(size && size % 4 === 0 && offset + size < image.length);
    assert.ok((address >= 0x40100000 && end <= 0x40107c00) ||
              (address >= 0x3ffe8000 && end <= 0x3fff8000));
    const bytes = image.subarray(offset, offset + size);
    for (const byte of bytes) checksum ^= byte;
    segments.push({ address, bytes });
    offset += size;
}
assert.ok(segments.some(({address, bytes}) => address >= 0x40100000 && entry >= address && entry < address + bytes.length));
assert.equal(image[(offset | 15)], checksum);

const fixture = JSON.parse(await readFile(new URL("../../targets/esp8266-esp01/pinout.json", import.meta.url)));
const device = (await listProbes()).find(p => p.serial === serial);
assert.ok(device?.tunnel);
const probe = await CortexProbe.connect({ serial });
const port = new SerialPort({ path: device.tunnel, baudRate: fixture.bootCapture.baud, autoOpen: false });
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
function call(method, ...values) {
    return new Promise((resolve, reject) => port[method](...values, error => error ? reject(error) : resolve()));
}
let incoming = Buffer.alloc(0);
let serialError;
port.on("data", bytes => { incoming = Buffer.concat([incoming, bytes]).subarray(-16384); });
port.on("error", error => { serialError = error; });

async function until(predicate, description, ms = 750) {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
        if (serialError) throw serialError;
        const result = predicate();
        if (result) return result;
        await wait(10);
    }
    throw new Error(`Timed out waiting for ${description}`);
}

function slip(bytes) {
    const result = [0xc0];
    for (const byte of bytes) {
        if (byte === 0xc0) result.push(0xdb, 0xdc);
        else if (byte === 0xdb) result.push(0xdb, 0xdd);
        else result.push(byte);
    }
    return Buffer.from([...result, 0xc0]);
}

function packet(opcode) {
    for (;;) {
        const first = incoming.indexOf(0xc0);
        const last = first < 0 ? -1 : incoming.indexOf(0xc0, first + 1);
        if (last < 0) return;
        const frame = [];
        for (let i = first + 1; i < last; ++i) {
            let byte = incoming[i];
            if (byte === 0xdb) byte = incoming[++i] === 0xdc ? 0xc0 : 0xdb;
            frame.push(byte);
        }
        incoming = incoming.subarray(last);
        if (frame.length >= 10 && frame[0] === 1 && frame[1] === opcode) return frame;
    }
}

function words(...values) {
    const data = Buffer.alloc(values.length * 4);
    values.forEach((value, i) => data.writeUInt32LE(value, 4 * i));
    return data;
}

async function rom(opcode, data, check = 0) {
    const header = Buffer.alloc(8);
    header[1] = opcode;
    header.writeUInt16LE(data.length, 2);
    header.writeUInt32LE(check, 4);
    await call("write", slip(Buffer.concat([header, data])));
    const reply = await until(() => packet(opcode), `ROM command 0x${opcode.toString(16)}`);
    assert.deepEqual(reply.slice(-2), [0, 0], "ROM response status");
}

async function exchange(command, expected) {
    incoming = Buffer.alloc(0);
    await call("write", command + "\n");
    return until(() => expected.exec(incoming.toString("latin1")), command.slice(0, 36));
}

function loadCommand(hex) {
    return `L ${crc32(Buffer.from(hex, "hex")).toString(16).padStart(8, "0")} ${hex}`;
}

let leaveMonitorRunning = false;
try {
    await probe.system.setPinout(fixture.runtimePinout);
    await probe.system.setPinoutRoutes(fixture.runtimeRoutes);
    await probe.safety.observe(15000);
    await call("open");
    await call("set", { dtr: true });
    await wait(100);
    await probe.gpio.resetEsp01({ loader: true });
    await wait(200);
    console.log("ROM banner:", incoming.toString("latin1").match(/rst cause:[^\r\n]+/)?.[0]);
    await call("update", { baudRate: 115200 });
    await wait(100);
    incoming = Buffer.alloc(0);
    const sync = Buffer.concat([Buffer.from([7, 7, 0x12, 0x20]), Buffer.alloc(32, 0x55)]);
    for (let attempt = 0;; ++attempt) {
        try {
            await rom(0x08, sync);
            break;
        } catch (error) {
            if (attempt === 4) throw error;
        }
    }
    for (const { address, bytes } of segments) {
        const block = 512;
        await rom(0x05, words(bytes.length, Math.ceil(bytes.length / block), block, address));
        for (let i = 0; i < bytes.length; i += block) {
            const chunk = bytes.subarray(i, i + block);
            const check = chunk.reduce((a, b) => a ^ b, 0xef);
            await rom(0x07, Buffer.concat([words(chunk.length, i / block, 0, 0), chunk]), check);
        }
    }
    await rom(0x06, words(0, entry));
    await until(() => incoming.includes("ESP01-MON 1"), "monitor startup");
    console.log("ROM RAM load and monitor startup passed");

    await exchange("I", /INFO 1 40107c00 00000000/);
    const params = "00000037 0000000c 00000000 00000000";
    if (option === "--load-only") {
        leaveMonitorRunning = true;
    } else await qualify(params);
} finally {
    try {
        if (port.isOpen && !leaveMonitorRunning) {
            await probe.gpio.resetEsp01();
            await call("update", { baudRate: 115200 });
            await wait(500);
            incoming = Buffer.alloc(0);
            await call("write", "AT\r\n");
            await until(() => incoming.includes("\r\nOK\r\n"), "original AT firmware after reset", 2000);
            console.log("Original flash firmware answered AT");
        }
    } finally {
        try { if (port.isOpen) await call("close"); }
        finally { await probe.close(); }
    }
}

async function qualify(params) {
    await exchange(`R ${params}`, /ERR unarmed/);
    await exchange(loadCommand("3022808000000000"), /OK load/);
    await exchange("L 00000000 00000000", /ERR image/);
    await exchange("R 0", /ERR args/);
    await exchange("I", /INFO 1 40107c00 00000008/);
    const [, cycleHex] = await exchange(`R ${params}`, /RUN\r?\nOK 00000043 ([0-9a-f]{8})/);
    assert.ok(parseInt(cycleHex, 16) > 0);
    await exchange("R ffffffff 00000002 00000000 00000000", /OK 00000001 [0-9a-f]{8}/);
    await exchange(loadCommand("3022808000000000".padEnd(2048, "0")), /OK load/);
    await exchange("I", /INFO 1 40107c00 00000400/);
    await exchange(`R ${params}`, /OK 00000043 [0-9a-f]{8}/);
    await exchange("L " + "0".repeat(2070), /ERR line/);
    await exchange("I", /INFO 1 40107c00 00000400/);
    console.log(`Function returned 0x43 in ${parseInt(cycleHex, 16)} cycles. Maximum upload, overflow recovery and argument checks passed.`);

    await exchange(loadCommand("c6ffff00"), /OK load/);
    incoming = Buffer.alloc(0);
    await call("write", `R ${params}\n`);
    await until(() => incoming.includes("RUN"), "watchdog payload entry");
    const watchdogStart = performance.now();
    await call("update", { baudRate: fixture.bootCapture.baud });
    await until(() => /rst cause:4/.test(incoming.toString("latin1")), "hardware watchdog reset", 5000);
    console.log(`Hardware watchdog reset passed (${Math.round(performance.now() - watchdogStart)} ms to ROM banner, host observed)`);
}
