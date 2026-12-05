import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { CortexProbe } from "../src/index.js";
import { SwdMemory } from "../src/swd.js";
import {
    classifyDeadlineVerdict, CODE_ADDR, decodeDmaMailbox, decodeUsartMailbox,
    DSF_MAGIC, DST_MAGIC, loadWasm, MAILBOX_ADDR, makeUart8N1Stimulus,
    runStandaloneInEmu, scorePrediction, sha256
} from "../src/downstream-predict.js";
import { activePins, verifyObserver } from "./jtag-profile-a.js";

const OBSERVER_SHA = "9f6693551c9402a870e25bb608e7eb7c26ee9b3343057d23c924d1ed8dd75375";
const DHCSR = 0xe000edf0, DCRSR = 0xe000edf4, DCRDR = 0xe000edf8, DEMCR = 0xe000edfc, AIRCR = 0xe000ed0c, VTOR = 0xe000ed08;

async function writeReg(memory, reg, value) {
    await memory.write32(DCRDR, value >>> 0);
    await memory.write32(DCRSR, 0x10000 | reg);
    for (let i = 0; i < 20; ++i) {
        if ((await memory.read32(DHCSR)) & (1 << 16)) return;
    }
    throw new Error(`DCRSR write timeout for reg ${reg}`);
}

async function resetAndHalt(memory) {
    await memory.write32(DHCSR, 0xa05f0003);
    await memory.write32(DEMCR, 0x01000001);
    await memory.write32(AIRCR, 0x05fa0004);
    await delay(15);
    for (let i = 0; i < 50; ++i) {
        if ((await memory.read32(DHCSR)) & (1 << 17)) break;
        await delay(2);
    }
    assert.ok((await memory.read32(DHCSR)) & (1 << 17), "Core did not halt on reset vector catch");
    await memory.write32(DEMCR, 0x01000000);
}

async function resetAndResumeObserver(memory) {
    await memory.write32(DEMCR, 0x00000000);
    await memory.write32(AIRCR, 0x05fa0004);
    await delay(40);
    await memory.write32(DHCSR, 0xa05f0000);
    await delay(20);
}

async function runStandaloneOnSilicon(memory, probe, binary, { magic, stimulus = null }) {
    await resetAndHalt(memory);
    const padded = Buffer.alloc((binary.length + 3) & ~3);
    binary.copy(padded);
    await memory.write32Block(CODE_ADDR, padded, { verify: true });
    await memory.write32Block(MAILBOX_ADDR, Buffer.alloc(64), { verify: false });
    await memory.write32(VTOR, CODE_ADDR);
    await writeReg(memory, 13, binary.readUInt32LE(0));
    await writeReg(memory, 15, binary.readUInt32LE(4) & ~1);
    await writeReg(memory, 16, 0x01000000);
    await memory.write32(DHCSR, 0xa05f0001); /* release C_HALT */

    if (stimulus) {
        const armDeadline = performance.now() + 1000;
        while (performance.now() < armDeadline) {
            if ((await memory.read32(MAILBOX_ADDR + 4)) === 1) break;
            await delay(1);
        }
        assert.equal(await memory.read32(MAILBOX_ADDR + 4), 1, "Standalone USART firmware did not arm");
        await probe.gpio.driveBatch({ mask: stimulus.mask, dwellUs: stimulus.dwellUs, values: stimulus.values });
    }

    const deadline = performance.now() + 3000;
    while (performance.now() < deadline) {
        if ((await memory.read32(MAILBOX_ADDR)) === magic) break;
        await delay(2);
    }
    const raw = await memory.readMemory(MAILBOX_ADDR, 48);
    const words = Array.from({ length: 12 }, (_, i) => raw.readUInt32LE(i * 4));
    assert.equal(words[0], magic, "Standalone firmware did not complete");
    return words;
}

async function cmdPredict({ fwDir, outputPath }) {
    const { emu, wasmSha256 } = await loadWasm();
    const emuHead = execFileSync("git", ["-C", "tools/cortex-emu", "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const probeHead = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const usartStim = makeUart8N1Stimulus(12, 0xa5, 52); /* D12 = PB7 */

    const scenarios = { "usart1-remap-rx": { label: "synthetic-functional", stimulus: usartStim },
        "dma-deadline-width": { label: "synthetic-timing-sensitive", stimulus: null } };

    for (const [scenario, magic, decoder, stimulus] of [
        ["usart1-remap-rx", DSF_MAGIC, decodeUsartMailbox, usartStim],
        ["dma-deadline-width", DST_MAGIC, decodeDmaMailbox, null]
    ]) {
        for (const variant of ["baseline", "candidate"]) {
            const elf = await readFile(join(fwDir, `${scenario}-${variant}.elf`));
            const bin = await readFile(join(fwDir, `${scenario}-${variant}.bin`));
            const run = runStandaloneInEmu(emu, bin, { magic, stimulus });
            assert.equal(run.completed, true, `Emulator did not complete ${scenario}-${variant}`);
            const decoded = decoder(run.words);
            let verdict = decoded.verdict;
            let timingInterval = null;
            if (scenario === "dma-deadline-width") {
                const cls = classifyDeadlineVerdict(decoded.elapsedCycles, decoded.deadlineCycles, decoded.dataOk);
                verdict = cls.verdict;
                timingInterval = cls.interval;
            }
            scenarios[scenario][variant] = {
                elfSha256: sha256(elf),
                binSha256: sha256(bin),
                verdict,
                timingInterval,
                decoded
            };
        }
        const base = scenarios[scenario].baseline.decoded;
        const cand = scenarios[scenario].candidate.decoded;
        scenarios[scenario].expectedFirstDivergence = scenario === "usart1-remap-rx"
            ? { field: "rxGot/rxByte", baseline: `${base.rxGot}/0x${base.rxByte.toString(16)}`, candidate: `${cand.rxGot}/0x${cand.rxByte.toString(16)}` }
            : { field: "elapsedCycles<=deadline", baseline: `${base.elapsedCycles}>${base.deadlineCycles}`, candidate: `${cand.elapsedCycles}<=${cand.deadlineCycles}` };
    }

    const prediction = {
        schemaVersion: 1,
        kind: "frozen-downstream-prediction",
        frozenAt: new Date().toISOString(),
        profileId: "blackpill-bluepill-profile-a",
        probeHead,
        cortexEmuHead: emuHead,
        wasmSha256,
        seed: 0x12345678,
        scenarios
    };
    const bytes = Buffer.from(`${JSON.stringify(prediction, null, 2)}\n`);
    await writeFile(outputPath, bytes, { flag: "wx" });
    const predictionSha256 = sha256(bytes);
    console.log(JSON.stringify({
        output: outputPath,
        predictionSha256,
        summary: Object.fromEntries(Object.entries(scenarios).map(([k, v]) => [k, {
            baseline: { verdict: v.baseline.verdict, timingInterval: v.baseline.timingInterval, cycles: v.baseline.decoded.elapsedCycles },
            candidate: { verdict: v.candidate.verdict, timingInterval: v.candidate.timingInterval, cycles: v.candidate.decoded.elapsedCycles },
            expectedFirstDivergence: v.expectedFirstDivergence
        }]))
    }, null, 2));
}

async function cmdVerify({ serial, predictionPath, expectedSha256, fwDir, outputPath }) {
    const predBytes = await readFile(predictionPath);
    const actualSha = sha256(predBytes);
    assert.equal(actualSha, expectedSha256, "Frozen prediction SHA-256 mismatch");
    const prediction = JSON.parse(predBytes.toString("utf8"));

    const observerImage = await readFile(new URL("../../targets/stm32f103c8/pinout-observer/.wicro/build/firmware.bin", import.meta.url));
    assert.equal(sha256(observerImage), OBSERVER_SHA);

    const probe = await CortexProbe.connect({ serial });
    const memory = new SwdMemory(probe);
    let masterInfo = null, preflight = null, postflight = null, runError = null;
    const observed = { scenarios: { "usart1-remap-rx": {}, "dma-deadline-width": {} } };

    try {
        masterInfo = await probe.system.info();
        assert.equal(masterInfo.profile, "blackpill-bluepill-profile-a");
        assert.deepEqual(await activePins(probe), [], "Probe GPIOs must be passive before run");
        preflight = await verifyObserver(probe, observerImage);

        await memory.open({ halfPeriodUs: 2 });
        await probe.gpio.receive(0xffff);

        for (const [scenario, magic, decoder, stimulus] of [
            ["usart1-remap-rx", DSF_MAGIC, decodeUsartMailbox, prediction.scenarios["usart1-remap-rx"].stimulus],
            ["dma-deadline-width", DST_MAGIC, decodeDmaMailbox, null]
        ]) {
            for (const variant of ["baseline", "candidate"]) {
                const bin = await readFile(join(fwDir, `${scenario}-${variant}.bin`));
                assert.equal(sha256(bin), prediction.scenarios[scenario][variant].binSha256,
                    `Binary hash mismatch for ${scenario}-${variant}`);
                const words = await runStandaloneOnSilicon(memory, probe, bin, { magic, stimulus });
                const decoded = decoder(words);
                observed.scenarios[scenario][variant] = {
                    binSha256: sha256(bin),
                    verdict: decoded.verdict,
                    decoded
                };
            }
        }
        await resetAndResumeObserver(memory);
    } catch (error) {
        runError = error;
        try { await resetAndResumeObserver(memory); } catch { /* ignore */ }
    } finally {
        try { await memory.close(); } catch { /* ignore */ }
        try { await probe.gpio.release(); } catch { /* ignore */ }
        try {
            if (!runError) {
                postflight = await verifyObserver(probe, observerImage);
                assert.deepEqual(await activePins(probe), [], "Probe GPIOs not passive after run");
            }
        } finally {
            await probe.close();
        }
    }
    if (runError) throw runError;

    const score = scorePrediction(prediction, observed);
    const result = {
        schemaVersion: 1,
        kind: "downstream-silicon-verification",
        recordedAt: new Date().toISOString(),
        serial,
        master: masterInfo,
        predictionSha256: actualSha,
        preflight,
        postflight,
        observed,
        score
    };
    await writeFile(outputPath, `${JSON.stringify(result, null, 2)}\n`, { flag: "wx" });
    console.log(JSON.stringify({ output: outputPath, predictionSha256: actualSha, score, postflight }, null, 2));
    if (!score.allMatched) process.exitCode = 1;
}

const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
        serial: { type: "string" },
        "fw-dir": { type: "string", default: "build/downstream-milestone/fw" },
        prediction: { type: "string" },
        "prediction-sha256": { type: "string" },
        result: { type: "string" },
        output: { type: "string" }
    }
});

const [cmd] = positionals;
if (cmd === "predict") {
    assert.ok(values.output, "Usage: predict-downstream.js predict --fw-dir DIR --output PREDICTION.json");
    await cmdPredict({ fwDir: values["fw-dir"], outputPath: values.output });
} else if (cmd === "verify") {
    assert.ok(values.serial && values.prediction && values["prediction-sha256"] && values.output,
        "Usage: predict-downstream.js verify --serial SERIAL --prediction FILE --prediction-sha256 HASH --fw-dir DIR --output RESULT.json");
    await cmdVerify({
        serial: values.serial, predictionPath: values.prediction,
        expectedSha256: values["prediction-sha256"], fwDir: values["fw-dir"], outputPath: values.output
    });
} else if (cmd === "replay") {
    assert.ok(values.prediction && values.result, "Usage: predict-downstream.js replay --prediction FILE --result FILE");
    const prediction = JSON.parse(await readFile(values.prediction, "utf8"));
    const result = JSON.parse(await readFile(values.result, "utf8"));
    const score = scorePrediction(prediction, result.observed);
    console.log(JSON.stringify(score, null, 2));
    if (!score.allMatched) process.exitCode = 1;
} else {
    throw new Error("Use subcommand 'predict', 'verify', or 'replay'");
}
