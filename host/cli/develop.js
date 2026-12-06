// @ts-check
"use strict";

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { copyFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { arch, cpus, hostname, release } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { CortexProbe, listProbes } from "../src/index.js";
import { preserveUf2Sectors, selectPicotool, uf2SectorSpan, validateUf2 } from "../src/install.js";
import { waitForBootsel } from "../src/serial.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const { values } = parseArgs({ options: { serial: { type: "string" }, picotool: { type: "string" },
    "sdk-path": { type: "string" }, "confirm-no-target": { type: "boolean" }, seconds: { type: "string", default: "10" } } });
assert.ok(values["confirm-no-target"], "The development runner requires --confirm-no-target; use the installer for a connected profile");
const seconds = Number(values.seconds);
assert.ok(Number.isFinite(seconds) && seconds >= 1 && seconds <= 300, "--seconds must be 1-300");
assert.equal(process.platform, "linux", "Automated development currently requires Linux USB discovery");
const picotool = selectPicotool(root, values.picotool ?? process.env.PICOTOOL, process.env.PICOTOOL_FETCH_FROM_GIT_PATH);
const buildId = randomBytes(12).toString("hex");
const output = join(root, "build/validation", buildId);
const recovery = join(root, "build/recovery");
const image = join(output, "firmware.uf2");
const cli = join(root, "host/cli/cortex-probe.js");

/** @param {string} command @param {string[]} args @param {boolean} [capture] */
function run(command, args, capture = false) {
    return execFileSync(command, args, { cwd: root, encoding: "utf8", timeout: 600000,
        stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit" });
}

/** @param {string} path */
async function digest(path) {
    return createHash("sha256").update(await readFile(path)).digest("hex");
}

/** @param {string} serial @param {{vid: string, pid: string}} usb */
async function reconnect(serial, usb) {
    const deadline = performance.now() + 10000;
    while (performance.now() < deadline) {
        const found = (await listProbes(usb)).find(device => device.serial === serial && device.master && device.tunnel);
        if (found) return found;
        await delay(150);
    }
    throw new Error(`Master and Tunnel did not reappear for ${serial}`);
}

/** @param {string} path */
async function previous(path) {
    try { return JSON.parse(await readFile(path, "utf8")); }
    catch (error) {
        if (/** @type {NodeJS.ErrnoException} */ (error).code !== "ENOENT") throw error;
        return null;
    }
}

/** @type {Record<string, any>} */
const report = { schemaVersion: 1, startedAt: new Date().toISOString(), buildId, status: "failed",
    verification: { electrical: false, externalTarget: false }, limitations: ["No external target or test wiring",
        "On-chip self-tests do not verify electrical behavior", "CPU load and acquisition saturation not measured"] };
let stage = "build";
await mkdir(output, { recursive: true });
try {
    report.git = { commit: run("git", ["rev-parse", "HEAD"], true).trim(),
        dirty: Boolean(run("git", ["status", "--porcelain"], true).trim()) };
    const sdk = values["sdk-path"] ? [`-DPICO_SDK_PATH=${resolve(values["sdk-path"] )}`] : [];
    run("cmake", ["-S", ".", "-B", "build", "-DPROBE_PROFILE=blackpill-standalone", "-DPROBE_MACRO_STORE_SERIAL=", "-DPROBE_BENCH_STORE_SERIAL=",
        `-DPROBE_BUILD_ID=${buildId}`, ...sdk]);
    run("cmake", ["--build", "build"]);
    const cache = await readFile(join(root, "build/CMakeCache.txt"), "utf8");
    report.configuration = Object.fromEntries([...cache.matchAll(/^(PICO_BOARD|PICO_PLATFORM|PICO_SDK_PATH|CMAKE_BUILD_TYPE|PROBE_\w+):[^=]+=(.*)$/gm)]
        .map(([, key, value]) => [key, value]));
    const vid = Number(report.configuration.PROBE_USB_VID).toString(16).padStart(4, "0");
    const pid = Number(report.configuration.PROBE_USB_PID).toString(16).padStart(4, "0");
    const usb = { vid, pid };
    await copyFile(join(root, "build/cortex_probe.uf2"), image);
    const flashBytes = 2 * 1024 * 1024;
    const imageBytes = await readFile(image);
    report.imageRange = validateUf2(imageBytes, flashBytes);
    report.imageSha256 = await digest(image);

    stage = "software-tests";
    run("cmake", ["-S", "tests", "-B", "build-tests"]);
    run("cmake", ["--build", "build-tests"]);
    run("ctest", ["--test-dir", "build-tests", "--output-on-failure"]);
    run("npm", ["--prefix", "host", "test"]);
    report.verification.software = true;

    stage = "identify";
    run(picotool, ["help", "load"], true);
    const matches = (await listProbes(usb)).filter(device => device.master && device.tunnel &&
        (!values.serial || values.serial.toLowerCase() === device.serial.toLowerCase()));
    assert.equal(matches.length, 1, "Expected one probe; use --serial to select the intended board");
    const { serial, master } = matches[0];
    assert.match(serial, /^[0-9a-f]{16}$/i);
    report.serial = serial;
    const selectors = ["--serial", serial, "--vid", vid, "--pid", pid];
    const rom = ["--ser", serial, "--vid", "0x2e8a", "--pid", "0x000f"];

    stage = "enter-rom";
    const handoff = JSON.parse(run(process.execPath, [cli, "bootsel", "--yes", ...selectors], true));
    assert.deepEqual(handoff, { acknowledged: true, romBootselVerified: true, serial });
    const romInfo = run(picotool, ["info", "-a", ...rom], true);
    report.silicon = { revision: /^\s*revision:\s*(\S+)/m.exec(romInfo)?.[1] ?? null,
        package: /^\s*package:\s*(\S+)/m.exec(romInfo)?.[1] ?? null };

    stage = "backup";
    const boardRecovery = join(recovery, serial);
    await mkdir(boardRecovery, { recursive: true });
    const backup = join(output, "preflash.uf2");
    run(picotool, ["save", "-p", "-v", backup, ...rom]);
    report.preflash = { path: backup, sha256: await digest(backup), master };
    const sectorBackup = join(output, "preflash-sectors.bin");
    const preservedImage = join(output, "sector-preserved.uf2");
    const span = uf2SectorSpan(report.imageRange.minAddress, report.imageRange.maxAddressExclusive);
    run(picotool, ["save", "-r", `0x${span.start.toString(16)}`, `0x${span.end.toString(16)}`, "-v", sectorBackup, ...rom]);
    const backupBytes = await readFile(sectorBackup);
    assert.equal(backupBytes.length, span.end - span.start, "Incomplete flash backup range");
    await writeFile(preservedImage, preserveUf2Sectors(imageBytes, backupBytes, flashBytes, span.start), { flag: "wx" });
    stage = "flash";
    run(picotool, ["load", "-u", "-v", preservedImage, ...rom]);
    report.verification.flashReadback = true;
    run(picotool, ["reboot", ...rom]);

    stage = "verify-application";
    report.ports = await reconnect(serial, usb);
    const probe = await CortexProbe.connect({ serial, ...usb });
    try {
        report.identity = await probe.system.info();
        assert.equal(report.identity.buildId, buildId, "The reconnected probe is not running this build");
    } finally { await probe.close(); }

    stage = "hardware-tests";
    report.diagnostics = JSON.parse(run(process.execPath, [cli, "report", ...selectors], true));
    report.timing = JSON.parse(run(process.execPath, [cli, "timing", ...selectors], true));
    report.acquisition = JSON.parse(run(process.execPath, [cli, "capture", "self-test", "--vcd",
        join(output, "internal-capture.vcd"), ...selectors], true));
    report.packedAcquisition = JSON.parse(run(process.execPath, [cli, "capture", "packed-self-test", ...selectors], true));
    report.usb = JSON.parse(run(process.execPath, ["host/cli/bench.js", "--seconds", String(seconds), ...selectors], true));
    assert.ok(report.diagnostics.internal?.results.length &&
        report.diagnostics.internal.results.every((/** @type {{status: string}} */ test) => ["pass", "protected"].includes(test.status)),
    "One or more on-chip checks failed or did not run");

    stage = "active-capture-bootsel";
    const activeProbe = await CortexProbe.connect({ serial, ...usb });
    let before;
    try {
        before = await activeProbe.diagnostics.platform();
        await activeProbe.safety.observe(10000);
        await activeProbe.capture.start({ hz: 10000, count: 65535, width: 1, mode: 3 });
        assert.equal((await activeProbe.capture.status()).state, "running");
        const active = await activeProbe.diagnostics.platform();
        assert.notEqual(active.sdkPioStateMachineMask, before.sdkPioStateMachineMask);
        assert.notEqual(active.sdkDmaMask, before.sdkDmaMask);
        await activeProbe.system.enterBootsel({ confirm: true });
    } finally { await activeProbe.close(); }
    assert.equal(await waitForBootsel(serial), true, "Probe did not enter ROM during active capture");
    run(picotool, ["reboot", ...rom]);
    await reconnect(serial, usb);
    const recovered = await CortexProbe.connect({ serial, ...usb });
    try {
        assert.equal((await recovered.system.info()).buildId, buildId);
        const after = await recovered.diagnostics.platform();
        assert.equal(after.sdkPioStateMachineMask, before.sdkPioStateMachineMask);
        assert.equal(after.sdkDmaMask, before.sdkDmaMask);
        await recovered.safety.observe();
        assert.equal((await recovered.capture.status()).state, "idle");
        report.activeCaptureBootsel = { stateBefore: "running", romSerialMatched: true,
            stateAfter: "idle", sdkPioMaskBefore: before.sdkPioStateMachineMask,
            sdkDmaMaskBefore: before.sdkDmaMask, sdkPioMaskAfter: after.sdkPioStateMachineMask,
            sdkDmaMaskAfter: after.sdkDmaMask, postBootResourceCheck: true };
    } finally { await recovered.close(); }

    stage = "retain-known-good";
    const lastPath = join(boardRecovery, "last-validation.json");
    const concurrent = ["master", "tunnel", "dap"].map(name => [name, report.usb.concurrent[name].value]);
    const { systemHz, peripheralHz, usbHz } = report.diagnostics.platform;
    const benchmarkSources = {};
    for (const path of ["host/cli/bench.js", "host/cli/capture-check.js", "host/src/index.js", "host/src/wire.js", "host/package-lock.json"]) {
        benchmarkSources[path] = await digest(join(root, path));
    }
    const probeConfiguration = Object.fromEntries(Object.entries(report.configuration)
        .filter(([name]) => name.startsWith("PROBE_") && name !== "PROBE_BUILD_ID")
        .sort(([first], [second]) => first.localeCompare(second)));
    const configuration = { workloadVersion: 1, seconds, host: hostname(), kernel: release(), node: process.version,
        arch: arch(), cpu: cpus()[0]?.model ?? null, benchmarkSources, probeConfiguration,
        vid, pid, systemHz, peripheralHz, usbHz, board: report.configuration.PICO_BOARD,
        platform: report.configuration.PICO_PLATFORM, sdkPath: report.configuration.PICO_SDK_PATH,
        buildType: report.configuration.CMAKE_BUILD_TYPE };
    const key = createHash("sha256").update(JSON.stringify(configuration)).digest("hex");
    const baselines = join(boardRecovery, "baselines");
    await mkdir(baselines, { recursive: true });
    const baselinePath = join(baselines, `${key}.json`);
    const baseline = await previous(baselinePath);
    const rates = Object.fromEntries(concurrent.map(([name, value]) => [name, value.payloadBytesPerSecond]));
    report.performance = { key, configuration, comparable: Boolean(baseline),
        baselineBuildId: baseline?.buildId ?? null, changes: {} };
    if (report.performance.comparable) {
        for (const [name, current] of Object.entries(rates)) {
            const old = baseline.rates[name];
            const percent = 100 * (current / old - 1);
            report.performance.changes[name] = { percent, regression: percent < -10 };
        }
    }
    const retained = join(boardRecovery, "last-known-good.uf2");
    const next = join(boardRecovery, `${buildId}.uf2`);
    await copyFile(image, next);
    assert.equal(await digest(next), report.imageSha256);
    await rename(next, retained);
    report.recoveryImage = retained;
    report.verification.internalHardware = true;
    report.status = "passed";
    report.finishedAt = new Date().toISOString();
    const pendingBaseline = join(baselines, `${buildId}.tmp`);
    await writeFile(pendingBaseline, JSON.stringify({ buildId, configuration, rates }, null, 2));
    await rename(pendingBaseline, baselinePath);
    await writeFile(lastPath, JSON.stringify(report, null, 2));
} catch (error) {
    report.failedStage = stage;
    report.error = error instanceof Error ? error.message : String(error);
    console.error(`${stage}: ${report.error}`);
    process.exitCode = 1;
} finally {
    report.finishedAt ??= new Date().toISOString();
    const path = join(output, "report.json");
    await writeFile(path, `${JSON.stringify(report, null, 2)}\n`);
    console.log(`Validation report: ${path}`);
}