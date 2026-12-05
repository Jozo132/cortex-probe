import assert from "node:assert/strict";
import { open, readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { CortexProbe, JtagTransport } from "../src/index.js";
import { decodeResetChain, exploreLayout, exploreSample, findDelays, inferIrSplits, matchDescriptions, measureShift, sha256 } from "../src/jtag-discovery.js";
import { activePins, verifyObserver } from "./jtag-profile-a.js";

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    serial: { type: "string" }, port: { type: "string" }, output: { type: "string" },
    candidate: { type: "string", multiple: true }, "sample-source": { type: "string" },
    "layout-source": { type: "string" },
    "select-jtag": { type: "boolean" }, "profile-a-recovery": { type: "boolean" },
    "half-period-us": { type: "string", default: "10" }, bound: { type: "string", default: "256" }
} });
const load = async path => JSON.parse(await readFile(path, "utf8"));
const [command, inputPath] = positionals;

if (command === "replay") {
    assert.ok(inputPath, "Usage: jtag-discover.js replay PROFILE.json");
    const profile = await load(inputPath);
    assert.equal(profile.schemaVersion, 1);
    const replay = measurement => {
        for (const trial of measurement.trials) assert.equal(sha256(Buffer.from(trial.captureHex, "hex")), trial.sha256);
        const candidates = findDelays(measurement.trials, measurement.bound);
        assert.deepEqual(candidates, measurement.candidates);
        const measuredBits = candidates.length === 1 ? candidates[0] : null;
        assert.equal(measuredBits, measurement.measuredBits);
        return { ...measurement, measuredBits };
    };
    const chain = decodeResetChain(replay(profile.reset));
    assert.deepEqual(chain, profile.chain);
    let boundaryBits = null;
    const layout = profile.sample ?? profile.layout;
    if (layout) assert.deepEqual(inferIrSplits(replay(layout.ir), replay(layout.bypass).measuredBits), layout.irSplits);
    if (profile.sample) {
        const bypass = replay(profile.sample.bypass).measuredBits - 1;
        assert.equal(bypass, profile.sample.bypassBits);
        const total = replay(profile.sample.data).measuredBits;
        boundaryBits = total === null ? null : total - bypass;
        assert.equal(boundaryBits, profile.sample.boundaryBits);
    }
    console.log(JSON.stringify({ chain, instructionLengths: profile.instructionLengths, boundaryBits, mappings: profile.mappings }));
} else {
    assert.equal(command, "discover", "Use discover or replay");
    assert.ok(Boolean(values.serial) !== Boolean(values.port), "Select exactly one probe with --serial or --port");
    assert.ok(values.output, "Supply a new --output path");
    const bound = Number(values.bound), halfPeriodUs = Number(values["half-period-us"]);
    assert.ok(Number.isInteger(bound) && bound >= 1 && bound <= 4096, "Shift bound must be 1-4096 bits");
    assert.ok(Number.isInteger(halfPeriodUs) && halfPeriodUs >= 1 && halfPeriodUs <= 50, "Half period must be 1-50 us");
    const descriptions = await Promise.all((values.candidate ?? []).map(async path => {
        const candidate = await load(path);
        const description = { ...(candidate.jtag ?? candidate), name: candidate.id ?? candidate.name, path };
        assert.ok(Array.isArray(description.tdoFirst), `Missing tdoFirst in ${path}`);
        return description;
    }));
    const source = values["sample-source"] ? await load(values["sample-source"]) : null;
    assert.ok(!source || !values["layout-source"], "Use one of --sample-source or --layout-source");
    const layoutFile = values["layout-source"] ? await load(values["layout-source"]) : null;
    const layoutSource = layoutFile?.jtag ?? layoutFile;
    const image = values["profile-a-recovery"] ? await readFile(new URL(
        "../../targets/stm32f103c8/pinout-observer/.wicro/build/firmware.bin", import.meta.url)) : null;
    if (image) assert.equal(sha256(image), "9f6693551c9402a870e25bb608e7eb7c26ee9b3343057d23c924d1ed8dd75375");

    const report = { schemaVersion: 1, kind: "jtag-runtime-profile", adapter: { serial: values.serial, port: values.port },
        target: { identification: "reset DR, TDO first" }, halfPeriodUs,
        selectJtag: Boolean(image || values["select-jtag"]), mappings: [], missing: [], errors: [] };
    const output = await open(values.output, "wx");
    try {
        const journal = await open(`${values.output}.captures.jsonl`, "wx");
        try {
            const save = (phase, trial) => journal.writeFile(`${JSON.stringify({ phase, ...trial })}\n`);
            const probe = await CortexProbe.connect({ serial: values.serial, path: values.port });
            const jtag = new JtagTransport(probe);
            try {
                report.adapter.master = await probe.system.info();
                assert.equal((await probe.system.capabilities()).jtag, true, "Master JTAG is not exposed");
                if (image) {
                    assert.equal(report.adapter.master.profile, "blackpill-bluepill-profile-a");
                    report.passiveBefore = await activePins(probe);
                    assert.deepEqual(report.passiveBefore, []);
                    report.preflight = await verifyObserver(probe, image);
                    report.target.observerSha256 = sha256(image);
                }
                await jtag.open({ halfPeriodUs });
                if (report.selectJtag) await jtag.reset({ selectJtag: true });
                report.reset = await measureShift(jtag, { bound, prepare: () => jtag.reset(), save: trial => save("reset", trial) });
                report.chain = decodeResetChain(report.reset);
                report.target.idCodesTdoFirst = report.chain.taps.map(tap => tap.idCode);
                report.candidates = matchDescriptions(report.chain, descriptions);
                report.instructionLengths = { perTapMeasured: null, documentedCandidates: report.candidates.map(candidate => ({
                    name: candidate.name, source: candidate.reference ?? candidate.source ?? candidate.path,
                    tdoFirst: candidate.tdoFirst.map(tap => tap.irBits)
                })) };
                if (source && report.chain.status === "enumerated") {
                    report.sample = await exploreSample(jtag, report.chain, source, save);
                } else {
                    if (layoutSource && report.chain.status === "enumerated") {
                        report.layout = await exploreLayout(jtag, report.chain, layoutSource, save);
                    }
                    report.missing.push(report.chain.status === "enumerated" ? "Trusted device-specific SAMPLE opcode and IR layout" :
                        "Unambiguous chain identification before SAMPLE");
                }
                const measured = report.sample ?? report.layout;
                if (measured) {
                    report.instructionLengths.measuredTotalBits = measured.ir.measuredBits;
                    report.instructionLengths.captureIrCandidates = measured.irSplits;
                    report.instructionLengths.documentedSelected = { source: measured.source.reference,
                        tdoFirst: measured.source.tdoFirst.map(tap => tap.irBits) };
                    if (measured.irSplits.candidates.length === 1 && !measured.irSplits.truncated) {
                        report.instructionLengths.perTapMeasured = measured.irSplits.candidates[0];
                    }
                    if (report.layout) report.missing[0] = "Trusted device-specific SAMPLE opcode";
                }
                report.missing.push("Independent fixture transitions for pin inference");
            } catch (error) { report.errors.push(String(error)); }
            try { await jtag.close(); }
            catch (error) { report.errors.push(`JTAG release: ${error}`); }
            try {
                if (report.preflight) report.restored = await verifyObserver(probe, image);
                report.finalMaster = await probe.system.info();
                if (image) {
                    report.passiveAfter = await activePins(probe);
                    assert.deepEqual(report.passiveAfter, []);
                }
            } catch (error) { report.errors.push(`Postflight: ${error}`); }
            finally { await probe.close(); }
        } finally { await journal.close(); }
        await output.writeFile(`${JSON.stringify(report, null, 2)}\n`);
    } finally { await output.close(); }
    console.log(JSON.stringify({ chain: report.chain, resetBits: report.reset?.measuredBits, instructionLengths: report.instructionLengths,
        boundaryBits: report.sample?.boundaryBits, missing: report.missing, restored: report.restored, errors: report.errors }));
    if (report.errors.length || report.chain?.status !== "enumerated") process.exitCode = 1;
}