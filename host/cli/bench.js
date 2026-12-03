// @ts-check
"use strict";

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { getDeviceList, InEndpoint, OutEndpoint } from "usb";
import { CortexProbe, listProbes } from "../src/index.js";
import { openSerial } from "../src/serial.js";

/** @param {import('../src/index.js').Transport} transport */
function tunnelEcho(transport) {
    /** @type {{expected: Buffer, result: Buffer, offset: number, done: (error?: Error) => void} | undefined} */
    let active;
    transport.onDisconnect(error => active?.done(error ?? new Error("Tunnel disconnected")));
    transport.onData(chunk => {
        if (!active) return;
        if (active.offset + chunk.length > active.result.length) return active.done(new Error("Tunnel excess bytes"));
        active.result.set(chunk, active.offset);
        active.offset += chunk.length;
        if (active.offset === active.result.length) {
            active.done(active.result.equals(active.expected) ? undefined : new Error("Tunnel integrity check failed"));
        }
    });
    /** @param {Buffer} expected @param {number} [timeout] */
    return (expected, timeout = 2000) => new Promise((resolve, reject) => {
        assert.ok(!active);
        const timer = setTimeout(() => done(new Error("Tunnel echo timeout")), timeout);
        /** @param {Error} [error] */
        const done = error => {
            if (active?.done !== done) return;
            active = undefined;
            clearTimeout(timer);
            if (error) reject(error);
            else resolve(undefined);
        };
        active = { expected, result: Buffer.alloc(expected.length), offset: 0, done };
        transport.write(expected).catch(done);
    });
}

/** @param {number} duration @param {number} payloadSize @param {() => Promise<unknown>} roundTrip @param {number} [depth] */
async function measure(duration, payloadSize, roundTrip, depth = 1) {
    const start = performance.now();
    const deadline = start + duration;
    const latency = [];
    const workers = await Promise.allSettled(Array.from({ length: depth }, async () => {
        do {
            const sent = performance.now();
            await roundTrip();
            latency.push(performance.now() - sent);
        } while (performance.now() < deadline);
    }));
    for (const worker of workers) if (worker.status === "rejected") throw worker.reason;
    const elapsedMs = performance.now() - start;
    latency.sort((left, right) => left - right);
    return { packets: latency.length, elapsedMs, depth, payloadSize, verifiedPayloadBytes: latency.length * payloadSize,
        payloadBytesPerSecond: latency.length * payloadSize * 1000 / elapsedMs,
        roundTripMs: { min: latency[0], p50: latency[Math.floor(latency.length * 0.5)],
            p95: latency[Math.floor(latency.length * 0.95)], p99: latency[Math.floor(latency.length * 0.99)], max: latency.at(-1) } };
}

async function main() {
    const { values } = parseArgs({ options: { serial: { type: "string" }, seconds: { type: "string", default: "10" },
        vid: { type: "string", default: "1209" }, pid: { type: "string", default: "0001" } } });
    const seconds = Number(values.seconds);
    if (!Number.isFinite(seconds) || seconds < 1 || seconds > 300) throw new Error("--seconds must be 1-300");
    const matches = (await listProbes(values)).filter(device => device.master && device.tunnel &&
        (!values.serial || values.serial.toLowerCase() === device.serial.toLowerCase()));
    if (matches.length !== 1) throw new Error("Expected one connected Cortex-probe; use --serial to select it");
    const { serial, master, tunnel } = matches[0];
    const candidates = getDeviceList().filter(({ deviceDescriptor }) =>
        deviceDescriptor.idVendor === Number.parseInt(values.vid, 16) &&
        deviceDescriptor.idProduct === Number.parseInt(values.pid, 16));
    const matchesBySerial = [];
    for (const device of candidates) {
        device.open();
        try {
            const identity = await new Promise((resolve, reject) => device.getStringDescriptor(
                device.deviceDescriptor.iSerialNumber, (error, value) => error ? reject(error) : resolve(value)));
            if (String(identity).toLowerCase() === serial.toLowerCase()) matchesBySerial.push(device);
        } finally { device.close(); }
    }
    if (matchesBySerial.length !== 1) throw new Error("Could not uniquely select the DAP USB device");
    const dap = matchesBySerial[0];
    let probe = await CortexProbe.connect({ path: master });
    try {
        const channel = await openSerial(/** @type {string} */ (tunnel));
        try {
            const echoTunnel = tunnelEcho(channel);
            dap.open();
            try {
                const dapInterface = dap.interface(4);
                dapInterface.claim();
                const out = dapInterface.endpoint(0x05);
                const input = dapInterface.endpoint(0x85);
                assert.ok(out instanceof OutEndpoint && input instanceof InEndpoint);
                out.timeout = input.timeout = 2000;
                /** @param {number[]} command @param {number[]} expected */
                const dapCommand = async (command, expected) => {
                    await new Promise((resolve, reject) => out.transfer(Buffer.from(command),
                        error => error ? reject(error) : resolve(undefined)));
                    const received = await new Promise((resolve, reject) => input.transfer(64,
                        (error, data) => error ? reject(error) : resolve(data)));
                    assert.deepEqual(received, Buffer.from(expected));
                };
                await dapCommand([0, 0xff], [0, 2, 64, 0]);
                await dapCommand([2, 1], [2, 0]);
                const before = await probe.system.diagnostics();
                assert.equal(before.stopped, false, "Recover explicitly before benchmarking a stopped probe");
                const pins = await Promise.all(Array.from({ length: 15 }, (_, index) => probe.gpio.status(index)));
                for (let pin = 15; pin < 29; pin++) pins.push(await probe.gpio.status(pin));
                for (const pin of pins.filter(({ pin }) => pin < 23 || pin > 25)) {
                    assert.equal(pin.function, 5);
                    assert.equal(pin.outputEnabled || pin.pullUp || pin.pullDown, false);
                    assert.equal(pin.inputEnabled, true);
                }
                await probe.safety.observe(1500);
                await probe.gpio.configure({ pin: "D0", mode: "input" });
                assert.equal((await probe.gpio.status(0)).observers, 1);
                await probe.tunnel.configure({ protocol: "software-loopback" });
                const masterPayload = randomBytes(1024);
                const tunnelPayload = randomBytes(1024);
                const capabilities = await probe.system.capabilities();
                const cpuBefore = capabilities.cpuActivity ? await probe.diagnostics.cpuActivity() : null;
                const results = await Promise.allSettled([
                    measure(seconds * 1000, masterPayload.length, async () => {
                        assert.deepEqual(await probe.system.echo(masterPayload), masterPayload);
                    }),
                    measure(seconds * 1000, tunnelPayload.length, () => echoTunnel(tunnelPayload)),
                    measure(seconds * 1000, 2, () => dapCommand([0, 0xf0], [0, 1, 0])),
                    (async () => {
                        const deadline = performance.now() + seconds * 1000;
                        while (performance.now() < deadline) {
                            await probe.safety.keepalive();
                            await delay(400);
                        }
                    })()
                ]);
                for (const result of results) if (result.status === "rejected") throw result.reason;
                let cpuActivity = null;
                if (cpuBefore) {
                    const after = await probe.diagnostics.cpuActivity();
                    const windowUs = Number(after.timestampUs - cpuBefore.timestampUs);
                    const core0ServiceUs = (after.core0ServiceUs - cpuBefore.core0ServiceUs) >>> 0;
                    const core1ServiceUs = (after.core1ServiceUs - cpuBefore.core1ServiceUs) >>> 0;
                    assert.ok(windowUs > 0 && core0ServiceUs > 0 && core0ServiceUs <= windowUs);
                    assert.equal(core1ServiceUs, 0, "USB benchmark should not dispatch work to core 1");
                    cpuActivity = { methodology: "instrumented-service-wall-time", windowUs,
                        core0ServiceUs, core1ServiceUs, core0Percent: 100 * core0ServiceUs / windowUs, core1Percent: 0 };
                    for (let attempt = 0; attempt < 16; ++attempt) {
                        const result = await probe.request(7, Buffer.of(42));
                        assert.equal(result.length, 5);
                        assert.equal(result[0], 0, "Core worker handshake failed");
                    }
                    const workerAfter = await probe.diagnostics.cpuActivity();
                    const workerUs = (workerAfter.core1ServiceUs - after.core1ServiceUs) >>> 0;
                    const workerWindowUs = Number(workerAfter.timestampUs - after.timestampUs);
                    assert.ok(workerUs > 0 && workerUs <= workerWindowUs);
                    Object.assign(cpuActivity, { workerSelfTest: { handshakes: 256, windowUs: workerWindowUs,
                        core1ServiceUs: workerUs, core1Percent: 100 * workerUs / workerWindowUs } });
                }
                const [masterResult, tunnelResult, dapResult] = results;
                let packedWithUsb = null;
                if (capabilities.packedCapture) {
                    const { checkPackedCapture } = await import("./capture-check.js");
                    let finished = false;
                    /** @param {() => Promise<void>} exchange */
                    const traffic = async exchange => {
                        let operations = 0;
                        while (!finished) {
                            await exchange();
                            ++operations;
                        }
                        return operations;
                    };
                    const [matrix, masterLoad, tunnelLoad, dapLoad] = await Promise.allSettled([
                        checkPackedCapture(probe).finally(() => { finished = true; }),
                        traffic(async () => assert.deepEqual(await probe.system.echo(masterPayload), masterPayload)),
                        traffic(() => echoTunnel(tunnelPayload)),
                        traffic(() => dapCommand([0, 0xf0], [0, 1, 0]))
                    ]);
                    if (matrix.status === "rejected") throw matrix.reason;
                    if (masterLoad.status === "rejected") throw masterLoad.reason;
                    if (tunnelLoad.status === "rejected") throw tunnelLoad.reason;
                    if (dapLoad.status === "rejected") throw dapLoad.reason;
                    assert.ok(masterLoad.value && tunnelLoad.value && dapLoad.value);
                    packedWithUsb = { ...matrix.value, overlappingExchanges: {
                        master: masterLoad.value, tunnel: tunnelLoad.value, dap: dapLoad.value } };
                }
                const profiles = [];
                const profileMs = Math.min(seconds * 1000, 1000);
                for (const size of [8, 64, 256, 1024]) {
                    const payload = randomBytes(size);
                    const masterEcho = async () => assert.deepEqual(await probe.system.echo(payload), payload);
                    await probe.safety.keepalive();
                    profiles.push({ interface: "master", ...await measure(profileMs, size, masterEcho) });
                    await probe.safety.keepalive();
                    profiles.push({ interface: "master", ...await measure(profileMs, size, masterEcho, 8) });
                    await probe.safety.keepalive();
                    profiles.push({ interface: "tunnel", ...await measure(profileMs, size, () => echoTunnel(payload)) });
                    await probe.safety.keepalive();
                }
                const captureControl = [];
                if (capabilities.capture) {
                    await probe.capture.start({ hz: 1000000, count: 4096, mode: 3 });
                    for (let attempt = 0; attempt < 100; ++attempt) {
                        if ((await probe.capture.status()).state === "done") break;
                        await delay(5);
                    }
                    for (let base = 0; base < 4096; base += 1024) {
                        const reads = Array.from({ length: 8 }, (_, index) => probe.capture.read(base + index * 128, 128));
                        const start = performance.now();
                        await probe.system.diagnostics();
                        captureControl.push(performance.now() - start);
                        for (const block of await Promise.all(reads)) assert.ok(block.every(sample => sample === 21));
                    }
                    await probe.capture.cancel();
                }
                assert.equal((await probe.system.diagnostics()).badFrames, before.badFrames);
                const captureTeardown = [];
                const idleResources = capabilities.capture ? await probe.diagnostics.platform() : null;
                const armCapture = async () => {
                    if (!idleResources) return;
                    await probe.capture.start({ hz: 10000, count: 4096, mode: 3 });
                    assert.equal((await probe.capture.status()).state, "running");
                    const active = await probe.diagnostics.platform();
                    assert.notEqual(active.sdkPioStateMachineMask, idleResources.sdkPioStateMachineMask);
                    assert.notEqual(active.sdkDmaMask, idleResources.sdkDmaMask);
                };
                /** @param {string} reason */
                const verifyCaptureReleased = async reason => {
                    if (!idleResources) return;
                    const current = await probe.diagnostics.platform();
                    assert.equal(current.sdkPioStateMachineMask, idleResources.sdkPioStateMachineMask, reason);
                    assert.equal(current.sdkDmaMask, idleResources.sdkDmaMask, reason);
                    captureTeardown.push(reason);
                };
                await probe.safety.observe();
                await armCapture();
                await probe.safety.release();
                await verifyCaptureReleased("release");
                await probe.safety.observe();
                await probe.gpio.configure({ pin: "D0", mode: "input" });
                await probe.tunnel.configure({ protocol: "software-loopback" });
                await probe.safety.observe(250);
                await armCapture();
                await delay(350);
                assert.equal((await probe.system.diagnostics()).expiries, before.expiries + 1);
                assert.equal((await probe.gpio.status(0)).observers, 0);
                await verifyCaptureReleased("watchdog");
                await assert.rejects(echoTunnel(tunnelPayload, 200), /timeout/);
                await probe.safety.observe();
                await probe.gpio.configure({ pin: "D0", mode: "input" });
                await probe.tunnel.configure({ protocol: "software-loopback" });
                await armCapture();
                const stopStarted = performance.now();
                await probe.safety.stop();
                const stopRoundTripMs = performance.now() - stopStarted;
                await verifyCaptureReleased("stop");
                assert.equal((await probe.system.diagnostics()).stopped, true);
                assert.equal((await probe.gpio.status(0)).observers, 0);
                await assert.rejects(probe.safety.observe(), /status 4/);
                await assert.rejects(echoTunnel(tunnelPayload, 200), /timeout/);
                await probe.safety.recover();
                await probe.safety.observe();
                await probe.gpio.configure({ pin: "D0", mode: "input" });
                await probe.tunnel.configure({ protocol: "software-loopback" });
                await armCapture();
                await probe.close();
                probe = await CortexProbe.connect({ path: master });
                assert.equal((await probe.system.diagnostics()).loopback, false);
                assert.equal((await probe.gpio.status(0)).observers, 0);
                await verifyCaptureReleased("master-close");
                if (idleResources) {
                    await probe.safety.observe();
                    assert.equal((await probe.capture.status()).state, "idle");
                    for (let iteration = 0; iteration < 32; ++iteration) {
                        if (iteration % 8 === 0) await probe.safety.keepalive();
                        await armCapture();
                        await probe.capture.cancel();
                        await verifyCaptureReleased(`cancel-cycle-${iteration + 1}`);
                    }
                }
                console.log(JSON.stringify({ serial, seconds, concurrent: { master: masterResult, tunnel: tunnelResult, dap: dapResult },
                    independentProfiles: profiles, diagnosticRttDuringQueuedCaptureReadsMs: captureControl,
                    watchdog: "passed", commandStop: "passed", masterCloseReopen: "passed", electricalVerification: false,
                    captureTeardown, cancelCycles: idleResources ? 32 : 0, stopRoundTripMs,
                    cpuActivity, packedWithUsb, pins }, null, 2));
            } finally { dap.close(); }
        } finally { await channel.close(); }
    } finally { await probe.close(); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });