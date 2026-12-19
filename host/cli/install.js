#!/usr/bin/env node
// @ts-check
"use strict";

import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { copyFile, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { getDeviceList, InEndpoint, OutEndpoint } from "usb";
import { CortexProbe, listProbes } from "../src/index.js";
import { classifyProbe, classifyResponsiveProbe, executeInstall, preserveUf2Sectors, runInstallCommand, selectPicotool, uf2SectorSpan, validateUf2 } from "../src/install.js";
import { listUsbDevices, waitForBootsel } from "../src/serial.js";
import { createCampaignProgress } from "../src/campaign-progress.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const { values } = parseArgs({ options: {
    serial: { type: "string" }, profile: { type: "string" }, "flash-bytes": { type: "string" },
    "confirm-write": { type: "boolean" }, "confirm-no-target": { type: "boolean" },
    "fast-iteration": { type: "boolean" },
    "firmware-image": { type: "string" }, "expected-build-id": { type: "string" },
    picotool: { type: "string" }, "sdk-path": { type: "string" },
    vid: { type: "string", default: "1209" }, pid: { type: "string", default: "0001" }
} });
assert.equal(process.platform, "linux", "Installer requires Linux USB discovery");
assert.match(values.serial ?? "", /^[0-9a-f]{16}$/i, "--serial must identify one probe");
assert.ok(["blackpill-standalone", "blackpill-bluepill-profile-a", "blackpill-connected"]
    .includes(values.profile ?? ""), "Select an explicit --profile");
assert.ok(values["confirm-write"], "Pass --confirm-write to authorize probe flash overwrite");
if (values.profile === "blackpill-standalone") assert.ok(values["confirm-no-target"], "Standalone requires --confirm-no-target");
assert.match(values["flash-bytes"] ?? "", /^[0-9]+$/, "Provide the independently verified physical flash size with --flash-bytes");
const flashBytes = Number(values["flash-bytes"]);
assert.ok(Number.isSafeInteger(flashBytes) && flashBytes >= 2097152 && flashBytes <= 8388608 &&
    (flashBytes & (flashBytes - 1)) === 0, "--flash-bytes must be a power of two from 2 MiB to 8 MiB");
assert.match(values.vid, /^[0-9a-f]{4}$/i);
assert.match(values.pid, /^[0-9a-f]{4}$/i);
assert.equal(Boolean(values["firmware-image"]), Boolean(values["expected-build-id"]),
    "Supply both --firmware-image and --expected-build-id for a prebuilt image");
if (values["expected-build-id"]) assert.match(values["expected-build-id"], /^[a-zA-Z0-9._-]{1,64}$/);
const serial = /** @type {string} */ (values.serial);
const profile = /** @type {string} */ (values.profile);
const usb = { vid: values.vid.toLowerCase(), pid: values.pid.toLowerCase() };
const rom = ["--ser", serial, "--vid", "0x2e8a", "--pid", "0x000f"];
const picotool = selectPicotool(root, values.picotool ?? process.env.PICOTOOL, process.env.PICOTOOL_FETCH_FROM_GIT_PATH);
const buildId = randomBytes(12).toString("hex");
const expectedBuildId = values["expected-build-id"] ?? buildId;
const output = join(root, "build/validation", buildId);
const build = join(root, "build/install", profile);
const image = join(output, "firmware.uf2");
const backup = join(output, values["fast-iteration"] ? "preflash-sectors.bin" : "preflash-full.bin");
const preservedImage = join(output, "firmware-preserved-sectors.uf2");
/** @type {Record<string, any>} */
const report = { schemaVersion: 1, startedAt: new Date().toISOString(), status: "failed", serial, profile, buildId,
    flashSize: { bytes: flashBytes, source: "operator-confirmed", picotoolGuessBytes: null },
    verification: { electrical: false, externalTarget: false },
    limitations: ["Wiring, power and target electrical behavior are not verified", "ROM and pre-application pin behavior is not verified",
        "Flash size is operator-supplied; picotool size is a content-based guess", "No target access was performed"] };
let stage = "detect";
const progress = createCampaignProgress();
/** @param {string} next */
function phase(next) {
    stage = next;
    progress.phase(`installation: ${stage}`);
}
/** @param {string} command @param {string[]} args @param {boolean} [capture] */
async function run(command, args, capture = false) {
    const timeoutMs = 600000;
    progress.phase(`installation: ${stage} (${command === picotool ? "picotool" : command === process.execPath ? "node" : command} ${args[0]})`,
        performance.now() + timeoutMs);
    const result = await runInstallCommand(command, args, { cwd: root, capture, timeoutMs });
    progress.phase(`installation: ${stage}`);
    return result;
}
async function connect() {
    const probe = await CortexProbe.connect({ serial, ...usb });
    progress.response();
    probe.on("response", progress.response);
    return probe;
}
/** @param {string} path */
async function digest(path) { return createHash("sha256").update(await readFile(path)).digest("hex"); }
async function detect() {
    const state = classifyProbe(await listUsbDevices(), await listProbes(usb), serial, usb);
    return classifyResponsiveProbe(state, async () => {
        const probe = await connect();
        try { return await probe.system.info(); }
        finally { await probe.close(); }
    });
}
async function reconnect() {
    const deadline = performance.now() + 15000;
    progress.phase("installation: reconnecting to application", deadline);
    do {
        const ports = (await listProbes(usb)).filter(device => device.serial.toLowerCase() === serial.toLowerCase());
        if (await detect() === "application" && ports.length === 1 && ports[0].master && ports[0].tunnel) return ports[0];
        await delay(150);
    } while (performance.now() < deadline);
    throw new Error("Selected application's two CDC interfaces did not appear");
}
async function checkDap() {
    const found = [];
    for (const device of getDeviceList().filter(({ deviceDescriptor }) =>
        deviceDescriptor.idVendor === parseInt(usb.vid, 16) && deviceDescriptor.idProduct === parseInt(usb.pid, 16))) {
        device.open();
        try {
            const identity = await new Promise((resolve, reject) => device.getStringDescriptor(device.deviceDescriptor.iSerialNumber,
                (error, value) => error ? reject(error) : resolve(value)));
            if (String(identity).toLowerCase() === serial.toLowerCase()) found.push(device);
        } finally { device.close(); }
    }
    assert.equal(found.length, 1, "DAP identity is not unique");
    const device = found[0];
    device.open();
    try {
        const interfaces = device.configDescriptor.interfaces.flat().filter(item => item.bAlternateSetting === 0);
        assert.deepEqual(interfaces.filter(item => item.bInterfaceClass === 2).map(item => item.bInterfaceNumber).sort(), [0, 2]);
        const dap = device.interface(4);
        dap.claim();
        try {
            const out = dap.endpoint(0x05), input = dap.endpoint(0x85);
            assert.ok(out instanceof OutEndpoint && input instanceof InEndpoint);
            out.timeout = input.timeout = 2000;
            const swd = Number(report.capabilities.cmsisDapSwd ?? report.capabilities.swd);
            for (const [command, expected] of [[[0, 255], [0, 2, 64, 0]], [[0, 240], [0, 1, swd]], [[2, 1], [2, swd]], [[3], [3, 0]]]) {
                await new Promise((resolve, reject) => out.transfer(Buffer.from(command), error => error ? reject(error) : resolve(undefined)));
                const response = await new Promise((resolve, reject) => input.transfer(64, (error, data) => error ? reject(error) : resolve(data)));
                assert.deepEqual(response, Buffer.from(expected));
                progress.response();
            }
        } finally { await new Promise((resolve, reject) => dap.release(true, error => error ? reject(error) : resolve(undefined))); }
    } finally { device.close(); }
}

try {
    phase("detect");
    await mkdir(output, { recursive: true });
    await executeInstall({
        detect: async () => { report.detectedState = await detect(); return report.detectedState; },
        enterRom: async () => {
            phase("enter-rom");
            const probe = await connect();
            try { report.previousIdentity = await probe.system.info(); await probe.system.enterBootsel({ confirm: true }); }
            finally { await probe.close(); }
            assert.ok(await waitForBootsel(serial), "Matching ROM device did not appear");
        },
        inspect: async () => {
            phase("inspect-rom");
            assert.equal(await detect(), "rom", "Selected ROM identity is missing or ambiguous");
            const info = await run(picotool, ["info", "-a", ...rom], true);
            const revision = /^\s*revision:\s*(\S+)/m.exec(info)?.[1];
            const packageName = /^\s*package:\s*(\S+)/m.exec(info)?.[1];
            assert.equal(revision, "A2", "Expected verified RP2350 A2 revision");
            assert.equal(packageName, "QFN60", "Expected RP2350A QFN60 package");
            progress.response();
            const guess = /^\s*flash size:\s*(\d+)K\s*$/m.exec(info);
            if (guess) {
                report.flashSize.picotoolGuessBytes = Number(guess[1]) * 1024;
                assert.equal(report.flashSize.picotoolGuessBytes, flashBytes, "Operator flash size disagrees with picotool guess");
            }
            report.silicon = { revision, package: packageName, rawInfo: info };
        },
        buildAndTest: async () => {
            phase("build-and-test");
            if (values["firmware-image"]) {
                await copyFile(resolve(values["firmware-image"]), image);
                report.expectedBuildId = expectedBuildId;
            } else {
                const sdk = values["sdk-path"] ? [`-DPICO_SDK_PATH=${resolve(values["sdk-path"])}`] : [];
                await run("cmake", ["-S", ".", "-B", build, `-DPROBE_PROFILE=${profile}`, `-DPROBE_BUILD_ID=${buildId}`,
                    "-DPROBE_MACRO_STORE_SERIAL=", "-DPROBE_BENCH_STORE_SERIAL=",
                    `-DPROBE_USB_VID=0x${usb.vid}`, `-DPROBE_USB_PID=0x${usb.pid}`, ...sdk]);
                await run("cmake", ["--build", build]);
                await run("cmake", ["-S", "tests", "-B", "build-tests"]);
                await run("cmake", ["--build", "build-tests"]);
                await run("ctest", ["--test-dir", "build-tests", "--output-on-failure"]);
                await run("npm", ["--prefix", "host", "test"]);
                await copyFile(join(build, "cortex_probe.uf2"), image);
                report.verification.software = true;
            }
            report.imageRange = validateUf2(await readFile(image), flashBytes);
            report.imageSha256 = await digest(image);
        },
        backup: async () => {
            phase("backup");
            assert.equal(await detect(), "rom", "Selected ROM identity changed before backup");
            const imageBytes = await readFile(image);
            const range = validateUf2(imageBytes, flashBytes);
            const span = uf2SectorSpan(range.minAddress, range.maxAddressExclusive);
            const start = values["fast-iteration"] ? span.start : 0x10000000;
            const end = values["fast-iteration"] ? span.end : 0x10000000 + flashBytes;
            await run(picotool, ["save", "-r", `0x${start.toString(16)}`, `0x${end.toString(16)}`, "-v", backup, ...rom]);
            assert.equal((await stat(backup)).size, end - start, "Incomplete flash backup range");
            progress.response();
            report.preflash = { path: backup, sha256: await digest(backup), bytes: end - start, startAddress: start,
                scope: values["fast-iteration"] ? "image-sector-span" : "full-flash", verifiedReadback: true };
            const preserved = preserveUf2Sectors(imageBytes, await readFile(backup), flashBytes, start);
            report.flashRange = validateUf2(preserved, flashBytes);
            await writeFile(preservedImage, preserved, { flag: "wx" });
            report.preservedImageSha256 = await digest(preservedImage);
        },
        flash: async () => {
            phase("flash");
            assert.equal(await detect(), "rom", "Selected ROM identity changed before flash");
            await run(picotool, ["load", "-u", "-v", preservedImage, ...rom]);
            progress.response();
            report.verification.flashReadback = true;
        },
        reboot: async () => { phase("reboot"); await run(picotool, ["reboot", ...rom]); },
        verify: async () => {
            phase("verify-application");
            report.ports = await reconnect();
            phase("verify-application");
            const probe = await connect();
            try {
                report.identity = await probe.system.info();
                report.capabilities = await probe.system.capabilities();
                assert.equal(report.identity.buildId, expectedBuildId);
                assert.equal(report.identity.profile, profile);
                report.gpio = [];
                for (let pin = 0; pin < 29; pin++) {
                    if (pin >= 23 && pin <= 25) continue;
                    const state = await probe.gpio.status(pin);
                    assert.equal(state.function, 5);
                    assert.equal(state.outputEnabled || state.pullUp || state.pullDown, false);
                    assert.equal(state.inputEnabled, true);
                    report.gpio.push(state);
                }
                report.diagnostics = await probe.diagnostics.selfTest();
                assert.ok(report.diagnostics.results.every((/** @type {{status: string}} */ item) => ["pass", "protected"].includes(item.status)));
                report.verification.internalDiagnostics = {
                    passed: report.diagnostics.results.filter((/** @type {{status: string}} */ item) => item.status === "pass").length,
                    protected: report.diagnostics.results.filter((/** @type {{status: string}} */ item) => item.status === "protected").length
                };
            } finally { await probe.close(); }
            report.tunnel = JSON.parse(await run(process.execPath, ["host/cli/cortex-probe.js", "tunnel", "loopback",
                "--serial", serial, "--vid", usb.vid, "--pid", usb.pid], true));
            assert.equal(report.tunnel.softwareLoopback, true);
            progress.response();
            await checkDap();
            report.verification.cdcInterfaces = [0, 2];
            report.verification.dapIdentificationAndProfileConnect = true;
        },
        promote: async () => {
            phase("promote");
            if (values["firmware-image"]) {
                report.status = "passed";
                return;
            }
            const directory = join(root, "build/recovery", serial);
            await mkdir(directory, { recursive: true });
            const next = join(directory, `${buildId}.uf2`);
            await copyFile(image, next);
            assert.equal(await digest(next), report.imageSha256);
            report.recoveryImage = join(directory, "last-known-good.uf2");
            await rename(next, report.recoveryImage);
            report.status = "passed";
        }
    });
} catch (error) {
    report.failedStage = stage;
    report.error = error instanceof Error ? error.message : String(error);
    progress.failure(error);
    process.exitCode = 1;
} finally {
    try {
        progress.phase("installation: writing report");
        report.finishedAt = new Date().toISOString();
        await writeFile(join(output, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
        progress.phase("installation report written");
        console.log(`Installation report: ${join(output, "report.json")}`);
    } finally { progress.close(); }
}
