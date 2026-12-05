import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { open, readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { CortexProbe, JtagTransport } from "../src/index.js";
import { checkBoundaryVector, parseProfileBsdl } from "../src/jtag-boundary.js";
import { decodeJtagIds } from "../src/jtag.js";
import { SwdMemory } from "../src/swd.js";

export async function activePins(probe) {
    const active = [];
    for (let pin = 0; pin <= 28; pin++) {
        const status = await probe.gpio.status(pin);
        if (status.outputEnabled || status.driver) active.push(status);
    }
    return active;
}

export async function verifyObserver(probe, image) {
    const memory = new SwdMemory(probe);
    try {
        await memory.open({ halfPeriodUs: 2 });
        const identity = await memory.readMemory(0x20000000, 8);
        assert.equal(identity.readUInt32LE(0), 0x4350504f, "Observer mailbox identity missing");
        assert.equal(identity.readUInt32LE(4), 1, "Observer mailbox version changed");
        assert.equal(await memory.read32(0xe0042000), 0x20036410);
        assert.equal((await memory.readMemory(0x1ffff7e8, 12)).toString("hex"), "1f0037000831343039303142");
        assert.ok((await memory.readMemory(0x08000000, image.length)).equals(image), "Observer image differs");
        const flashCr = await memory.read32(0x40022010);
        assert.ok(flashCr & 0x80, "Observer flash is unlocked");
        const request = ((await memory.read32(0x20000008)) + 1) >>> 0;
        await memory.write32(0x20000008, request);
        const deadline = performance.now() + 1000;
        let ack;
        do { ack = await memory.read32(0x2000000c); if (ack !== request) await delay(2); }
        while (ack !== request && performance.now() < deadline);
        assert.equal(ack, request, "Observer did not acknowledge a fresh request");
        return { flashCr, exactImage: true, request, ack };
    } finally { await memory.close(); }
}

export async function scanProfileA({ probe, profile, image, bsdl = null, saveRaw = async () => {} }) {
    const jtag = new JtagTransport(probe);
    const report = { halfPeriodUs: 10, maximumClockHz: 50000, rawDiscoveryHex: [], errors: [] };
    try {
        report.master = await probe.system.info();
        assert.equal(report.master.profile, profile.id);
        assert.equal((await probe.system.capabilities()).jtag, true, "Installed firmware does not expose Master JTAG");
        report.passiveBefore = await activePins(probe);
        assert.deepEqual(report.passiveBefore, [], "Probe GPIOs must be passive before JTAG");
        report.preflight = await verifyObserver(probe, image);
        await jtag.open({ halfPeriodUs: report.halfPeriodUs });
        await jtag.reset({ selectJtag: true });
        const captures = [];
        for (let attempt = 0; attempt < 2; attempt++) {
            if (attempt) await jtag.reset();
            const raw = await jtag.scan("DR", Buffer.alloc(12, 0xff), 96);
            report.rawDiscoveryHex.push(raw.toString("hex"));
            await saveRaw(raw);
            captures.push(raw);
        }
        report.taps = captures.map(raw => decodeJtagIds(raw, profile.jtag.tdoFirst));
        assert.ok(report.taps.every(taps => taps.every(tap => tap.matches)), "Unexpected JTAG ID or chain order");
        assert.ok(captures.every(raw => raw.readUInt32LE(8) === 0xffffffff), "Unexpected additional TAP or stuck TDO");
        assert.ok(captures[0].equals(captures[1]), "The two TAP captures differ");
        if (bsdl) {
            const [core, boundary] = profile.jtag.tdoFirst;
            const observedId = report.taps[0][1].observed;
            assert.equal(((observedId ^ bsdl.idCode) & bsdl.idMask) >>> 0, 0, "BSDL ID does not match the observed boundary TAP");
            const instruction = core.bypass | (bsdl.sampleOpcode << core.irBits);
            const irBits = core.irBits + boundary.irBits;
            const length = 1 + bsdl.boundaryLength;
            await jtag.scan("IR", Buffer.of(instruction & 0xff, instruction >>> 8), irBits);
            const raw = await jtag.scan("DR", Buffer.alloc(Math.ceil(length / 8)), length);
            report.sample = { bits: length, captureHex: raw.toString("hex") };
            await saveRaw(raw);
            assert.equal(raw[0] & 1, 0, "Cortex-M3 BYPASS capture bit was not zero");
            report.sample.levels = checkBoundaryVector(raw, bsdl.channels).levels;
        }
    } catch (error) {
        report.errors.push(String(error));
    }
    try {
        await jtag.close();
        if (report.preflight) report.restored = await verifyObserver(probe, image);
        report.finalMaster = await probe.system.info();
        report.passiveAfter = await activePins(probe);
        assert.deepEqual(report.passiveAfter, [], "Probe GPIOs not passive after release");
    } catch (error) {
        report.errors.push(`Restoration: ${error}`);
    }
    return report;
}

async function main() {
    const { values } = parseArgs({ options: { serial: { type: "string" }, output: { type: "string" }, bsdl: { type: "string" } } });
    assert.match(values.serial ?? "", /^[a-f0-9]{16}$/i, "Use an explicit --serial");
    assert.ok(values.output, "Supply a new --output path");
    const profile = JSON.parse(await readFile(new URL("../targets/blue-pill-rp2350a.json", import.meta.url), "utf8"));
    const bsdl = values.bsdl ? parseProfileBsdl(await readFile(values.bsdl), profile) : null;
    const image = await readFile(new URL("../../targets/stm32f103c8/pinout-observer/.wicro/build/firmware.bin", import.meta.url));
    const imageSha256 = createHash("sha256").update(image).digest("hex");
    assert.equal(imageSha256, "9f6693551c9402a870e25bb608e7eb7c26ee9b3343057d23c924d1ed8dd75375");
    const output = await open(values.output, "wx");
    let report;
    try {
        const rawFile = await open(`${values.output}.tdo`, "wx");
        try {
            const probe = await CortexProbe.connect({ serial: values.serial });
            try { report = await scanProfileA({ probe, profile, image, bsdl, saveRaw: bytes => rawFile.writeFile(bytes) }); }
            finally { await probe.close(); }
        } finally { await rawFile.close(); }
        const evidence = { schemaVersion: 1, source: "physical", serial: values.serial, imageSha256, bsdl, ...report };
        await output.writeFile(`${JSON.stringify(evidence, null, 2)}\n`);
    } finally { await output.close(); }
    console.log(JSON.stringify({ taps: report.taps, rawDiscoveryHex: report.rawDiscoveryHex, sample: report.sample,
        restored: report.restored, errors: report.errors }));
    if (report.errors.length) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();