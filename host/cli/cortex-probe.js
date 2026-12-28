#!/usr/bin/env node
// @ts-check
"use strict";

import { randomBytes } from "node:crypto";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readFile, realpath, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { CortexProbe, listProbes } from "../src/index.js";
import { openSerial, waitForBootsel } from "../src/serial.js";
import { assessPinoutEvidence, assessPinWalk } from "../src/targets.js";
import { captureVcd } from "../src/vcd.js";
import { captureResult, checkPackedCapture } from "./capture-check.js";
import { characterize } from "./characterize.js";

const usage = `Usage: cortex-probe [--serial ID | --port PATH] [--vid HEX --pid HEX] <command>
Commands: list, info, capabilities, swio-info, self-test, diagnostics, gpio D0..D17,
          fixture [POLICY.json], reboot, debug-info [--auto-swap],
          bk-info --cen GP, bk-read FILE --cen GP, bk-pins --cen GP,
          icp-config CONFIG.bin --yes [--auto-swap], icp-erase --yes [--auto-swap],
          program IMAGE.bin [--native [--region aprom|ldrom] [--auto-swap] | --minichlink PATH],
          debug [--native [--gdb-port PORT] [--allow-flash] [--auto-swap] | --minichlink PATH],
          tunnel loopback [--tunnel-port PATH], timing, hardware-self-test, report [--human],
          stop, recover, bootsel --yes, capture [--mask GPIO_MASK] [--vcd PATH], capture self-test | packed-self-test,
          pinout-evidence PATH, pinout-walk PATH, characterize --suite all|gpio|exti|timers|uart|spi|i2c|adc|dma|cpu|system|safety|async,
          modules build|validate|plan|install|list|inspect|parameters|start|monitor|remove,
          hil live|live-sweep|live-discover|run|sweep|discover|compare|replay|report,
          io plan|alternatives MODULE.module CONFIG.json | io capabilities --serial ID | io rebind CONFIG.json --serial ID`;

/** @param {import('../src/index.js').Transport} tunnel */
async function checkLoopback(tunnel) {
    const expected = randomBytes(256);
    const received = Buffer.alloc(expected.length);
    let offset = 0;
    await new Promise((resolve, reject) => {
        const timer = setTimeout(() => finish(new Error("Tunnel loopback timed out")), 2000);
        /** @param {Error} [error] */
        const finish = error => {
            clearTimeout(timer);
            if (error) reject(error);
            else resolve(undefined);
        };
        tunnel.onDisconnect(error => finish(error ?? new Error("Tunnel disconnected")));
        tunnel.onData(chunk => {
            if (chunk.length > received.length - offset) return finish(new Error("Unexpected tunnel data"));
            received.set(chunk, offset);
            offset += chunk.length;
            if (offset === received.length) finish(received.equals(expected) ? undefined : new Error("Tunnel data mismatch"));
        });
        tunnel.write(expected).catch(finish);
    });
    return { softwareLoopback: true, bytes: expected.length, electricalVerification: false };
}

async function main() {
    const { positionals, values } = parseArgs({ allowPositionals: true, options: {
        help: { type: "boolean", short: "h" }, port: { type: "string" }, serial: { type: "string" },
        vid: { type: "string" }, pid: { type: "string" }, "tunnel-port": { type: "string" },
        human: { type: "boolean" }, yes: { type: "boolean" }, vcd: { type: "string" },
        suite: { type: "string" }, seed: { type: "string" }, repeat: { type: "string" }, evidence: { type: "string" },
        native: { type: "boolean" }, "gdb-port": { type: "string" }, "allow-flash": { type: "boolean" },
        "auto-swap": { type: "boolean" }, cen: { type: "string" },
        direction: { type: "string" }, minichlink: { type: "string" }, mask: { type: "string" }, region: { type: "string" }
    } });
    const [command, argument, ...extra] = positionals;
    if (values.help || !command) return console.log(usage);
    if (command === "modules") return (await import("./modules.js")).moduleCommand(argument, extra, values);
    if (command === "hil" && argument) return (await import("./modules.js")).hilCommand(argument, extra, values);
    if (command === "io") return (await import("./io.js")).ioCommand(argument, extra, values);
    if (extra.length || (argument && !["gpio", "tunnel", "capture", "pinout-evidence", "pinout-walk", "program", "fixture", "icp-config", "bk-read"].includes(command))) throw new Error(usage);
    if (["bk-info", "bk-read", "bk-pins"].includes(command)) {
        if (!values.serial || values.port || values["tunnel-port"] || !/^(?:[0-9]|1[0-5])$/.test(values.cen ?? "") ||
            (command === "bk-read" && !argument)) throw new Error(usage);
        return (await import("./beken.js")).bekenCommand(values, argument, command === "bk-pins");
    }
    if (values.cen !== undefined) throw new Error(usage);
    if (values.port && values.serial) throw new Error("Choose either --serial or --port");
    if (values.minichlink !== undefined && !["program", "debug"].includes(command)) throw new Error(usage);
    if (values.native !== undefined && (!["program", "debug"].includes(command) || values.minichlink !== undefined)) throw new Error(usage);
    if (values.region !== undefined && (command !== "program" || !values.native || !["aprom", "ldrom"].includes(values.region))) throw new Error(usage);
    if ((values["gdb-port"] !== undefined || values["allow-flash"] !== undefined) &&
        (command !== "debug" || !values.native)) throw new Error(usage);
    if (values["gdb-port"] !== undefined && !/^\d+$/.test(values["gdb-port"])) throw new Error(usage);
    if (command === "debug-info") return (await import("./native-debug.js")).nativeDebugCommand(values, command);
    if (command === "icp-config" || command === "icp-erase") {
        if (!values.yes || (command === "icp-config" && !argument)) throw new Error(usage);
        return (await import("./native-debug.js")).nativeDebugCommand(values, command, argument);
    }
    if (command === "program" || command === "debug") {
        if (command === "program" && !argument) throw new Error(usage);
        if (values.native) return (await import("./native-debug.js")).nativeDebugCommand(values, command, argument);
        return (await import("./wch.js")).wchCommand(values, command, argument);
    }
    if (command === "characterize") return characterize(values);
    if (values.vcd !== undefined && (command !== "capture" || !values.vcd || argument === "packed-self-test")) throw new Error(usage);
    if (values.mask !== undefined && (command !== "capture" || argument ||
        !/^(?:0x[0-9a-f]+|[0-9]+)$/i.test(values.mask) || Number(values.mask) < 1 || Number(values.mask) > 0x3ffff)) {
        throw new Error("Capture --mask must select GP0–GP17");
    }
    if (command === "list") return console.log(JSON.stringify(await listProbes(values), null, 2));
    if (command === "pinout-evidence" || command === "pinout-walk") {
        if (!argument) throw new Error(usage);
        const policy = JSON.parse(await readFile(new URL("../targets/blue-pill-rp2350a.json", import.meta.url), "utf8"));
        const evidence = JSON.parse(argument === "-" ? readFileSync(0, "utf8") : await readFile(argument, "utf8"));
        const result = command === "pinout-evidence" ? assessPinoutEvidence(policy, evidence) : assessPinWalk(policy, evidence);
        if (!result.complete) process.exitCode = 1;
        return console.log(JSON.stringify({ ...result, source: evidence.source, physicalVerification: false, targetOperationsAuthorized: false }, null, 2));
    }
    if (command === "hil") throw new Error(`${command} is unavailable on the target-free prototype`);
    if (!["info", "capabilities", "fixture", "reboot", "swio-info", "self-test", "diagnostics", "gpio", "tunnel", "timing", "hardware-self-test", "report", "stop", "recover", "bootsel", "capture"].includes(command) ||
        (command === "capture" && argument && !["self-test", "packed-self-test"].includes(argument))) {
        throw new Error(usage);
    }
    if ((command === "gpio" && !/^D(?:[0-9]|1[0-7])$/.test(argument ?? "")) ||
        (command === "tunnel" && argument !== "loopback")) throw new Error(usage);
    let masterPath = values.port;
    let tunnelPath = values["tunnel-port"];
    let bootselSerial;
    if (command === "bootsel") {
        if (!values.yes) throw new Error("BOOTSEL releases probe resources and disconnects USB; pass --yes to confirm");
        if (process.platform === "linux") {
            const explicitPath = masterPath && await realpath(masterPath);
            const matches = (await listProbes(values)).filter(device => device.master &&
                (!explicitPath || device.master === explicitPath) &&
                (!values.serial || values.serial.toLowerCase() === device.serial.toLowerCase()));
            if (matches.length !== 1) throw new Error("Expected one identified Cortex-probe Master port for BOOTSEL");
            masterPath = matches[0].master;
            bootselSerial = matches[0].serial;
        }
    }
    if (command === "tunnel" && !tunnelPath) {
        const matches = (await listProbes(values)).filter(device => device.master && device.tunnel &&
            (!masterPath || device.master === masterPath) &&
            (!values.serial || values.serial.toLowerCase() === device.serial.toLowerCase()));
        if (matches.length !== 1) throw new Error("Expected one Master/Tunnel pair; specify the serial or both ports");
        masterPath = matches[0].master;
        tunnelPath = matches[0].tunnel;
    }
    if (command === "tunnel" && (!tunnelPath || tunnelPath === masterPath || (values["tunnel-port"] && !masterPath))) {
        throw new Error("Explicit loopback requires distinct --port and --tunnel-port paths");
    }
    const probe = await CortexProbe.connect({ ...values, path: masterPath });
    try {
        let result;
        switch (command) {
            case "info": result = await probe.system.info(); break;
            case "capabilities": result = await probe.system.capabilities(); break;
            case "fixture":
                if (argument) await probe.system.setFixture(JSON.parse(await readFile(argument, "utf8")));
                result = await probe.system.getFixture();
                break;
            case "reboot": await probe.system.reboot(); result = { acknowledged: true }; break;
            case "swio-info": {
                const registers = await probe.swio.begin();
                try {
                    if (await probe.swio.read(0x7c) !== registers.capability) {
                        throw new Error("SWIO capability register changed after attach");
                    }
                    result = Object.fromEntries(Object.entries(registers).map(([name, value]) =>
                        [name, `0x${value.toString(16).padStart(8, "0")}`]));
                } finally {
                    await probe.safety.release();
                }
                break;
            }
            case "diagnostics": result = await probe.system.diagnostics(); break;
            case "hardware-self-test": {
                const internal = await probe.diagnostics.selfTest();
                if (internal.results.some(test => !["pass", "protected"].includes(test.status))) process.exitCode = 1;
                result = internal;
                break;
            }
            case "report": {
                const identity = await probe.system.info();
                const capabilities = await probe.system.capabilities();
                const platform = await probe.diagnostics.platform();
                const safety = await probe.system.diagnostics();
                const pins = [];
                for (let pin = 0; pin <= 28; pin++) pins.push(await probe.gpio.status(pin));
                const internal = safety.stopped ? null : await probe.diagnostics.selfTest();
                if (values.human) {
                    console.log(`${identity.product} ${identity.firmware} (${identity.board})`);
                    console.log(`Clocks: system ${platform.systemHz} Hz, peripheral ${platform.peripheralHz} Hz, USB ${platform.usbHz} Hz`);
                    console.log(`SRAM: ${platform.initializedAndZeroedBytes} static bytes of ${platform.sramBytes} bytes`);
                    console.log(`Resources: DMA mask 0x${platform.sdkDmaMask.toString(16)}, PIO state machine mask 0x${platform.sdkPioStateMachineMask.toString(16)}`);
                    console.log(`Safety: ${safety.stopped ? "stopped" : "ready"}; ${safety.badFrames} bad frames, ${safety.expiries} lease expiries`);
                    for (const pin of pins) {
                        if (pin.outputEnabled || pin.driver || pin.observers) {
                            console.log(`GP${pin.pin}: output ${pin.outputEnabled}, owner ${pin.driver}, observers 0x${pin.observers.toString(16)}`);
                        }
                    }
                    if (internal) for (const test of internal.results) console.log(`${test.name}: ${test.status} (${test.detail})`);
                    else console.log("Internal checks not run while stopped");
                    return;
                }
                result = { identity, capabilities, platform, safety, pins, internal, electricalVerification: false };
                break;
            }
            case "self-test": await probe.system.selfTest(); result = { onboardSelfTestRequested: true }; break;
            case "stop": await probe.safety.stop(); result = { stopped: true }; break;
            case "recover": await probe.safety.recover(); result = { mode: "replay", stopped: false }; break;
            case "bootsel": {
                await probe.system.enterBootsel({ confirm: true });
                const verified = bootselSerial ? await waitForBootsel(bootselSerial) : null;
                result = { acknowledged: true, romBootselVerified: verified, serial: bootselSerial };
                if (verified === false) process.exitCode = 1;
                break;
            }
            case "gpio":
                await probe.safety.observe();
                await probe.gpio.configure({ pin: argument, mode: "input" });
                result = { pin: argument, mode: "input", lease: "released on exit" };
                break;
            case "timing": {
                await probe.safety.observe();
                await probe.timing.start([0, 100, 1000, 10000, 50000]);
                await delay(100);
                const timing = await probe.timing.read();
                if (!timing.count || timing.count !== timing.complete) throw new Error("Timing diagnostic incomplete");
                result = { internalOnly: true, ...timing };
                break;
            }
            case "capture": {
                const internal = argument === "self-test";
                await probe.safety.observe();
                if (argument === "packed-self-test") {
                    result = await checkPackedCapture(probe);
                    break;
                }
                let overflowTest = false;
                if (internal) {
                    await probe.capture.start({ hz: 1000000, count: 32, mode: 4 });
                    assert.equal((await captureResult(probe)).state, "overflow");
                    overflowTest = true;
                }
                const count = internal ? 4096 : 256;
                const mask = values.mask === undefined ? 0xffff : Number(values.mask);
                await probe.capture.start({ hz: internal ? 20000000 : 1000000, count, mask, mode: internal ? 5 : 0 });
                const status = await captureResult(probe);
                if (status.state !== "done") throw new Error(`Capture stopped with status ${status.state}`);
                const samples = [];
                for (let offset = 0; offset < count; offset += 128) samples.push(...await probe.capture.read(offset, 128));
                if (internal) {
                    assert.equal(samples.length, count);
                    for (const [index, value] of samples.entries()) {
                        assert.equal(value, count - 1 - index, `Internal capture mismatch at sample ${index}`);
                    }
                }
                if (values.vcd) await writeFile(values.vcd, captureVcd(samples, { ...status, mask }), { flag: "wx" });
                result = { ...status, internal, overflowTest, samples: internal ? samples.length : samples,
                    ...(internal ? { pattern: "countdown" } : {}), ...(values.vcd ? { vcd: values.vcd } : {}),
                    electricalVerification: false };
                break;
            }
            case "tunnel": {
                const tunnel = await openSerial(/** @type {string} */ (tunnelPath));
                try {
                    await probe.safety.observe();
                    await probe.tunnel.configure({ protocol: "software-loopback" });
                    result = await checkLoopback(tunnel);
                } finally {
                    try { await probe.safety.release(); }
                    finally { await tunnel.close(); }
                }
                break;
            }
        }
        console.log(JSON.stringify(result, (_, value) => typeof value === "bigint" ? value.toString() : value, 2));
    } finally {
        await probe.close();
    }
}

main().catch(error => {
    if (typeof error?.code === "string" && Array.isArray(error.reasons) && error.alternatives) {
        console.error(JSON.stringify({status:"route-plan-rejected",code:error.code,message:error.message,
            reasons:error.reasons,alternatives:error.alternatives},null,2));
    } else console.error(error.message);
    process.exitCode = 1;
});
