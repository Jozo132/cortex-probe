import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { CortexProbe } from "../src/index.js";
import { SwdMemory } from "../src/swd.js";
import { loadProfileAMatrix, summarizeMatrix } from "../src/gpio-af-matrix.js";
import { buildMinimizeCommand, GAF_OP, generateCampaign } from "../src/gpio-af-generator.js";
import { compareCase, createEmuSession, runCaseInEmu } from "../src/gpio-af-replay.js";
import { captureResult } from "./capture-check.js";
import { activePins, verifyObserver } from "./jtag-profile-a.js";

const MAILBOX_ADDR = 0x20003000;
const CASES_ADDR   = 0x20003040;
const RESULTS_ADDR = 0x20003840;
const AGENT_LOAD   = 0x20000400;
const GAF_MAGIC    = 0x47414631;
const OBSERVER_SHA = "9f6693551c9402a870e25bb608e7eb7c26ee9b3343057d23c924d1ed8dd75375";
const DHCSR = 0xe000edf0, DCRSR = 0xe000edf4, DCRDR = 0xe000edf8, DEMCR = 0xe000edfc, AIRCR = 0xe000ed0c, VTOR = 0xe000ed08;

const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

async function writeReg(memory, reg, value) {
    await memory.write32(DCRDR, value >>> 0);
    await memory.write32(DCRSR, 0x10000 | reg);
    for (let i = 0; i < 20; ++i) {
        if ((await memory.read32(DHCSR)) & (1 << 16)) return;
    }
    throw new Error(`DCRSR write timeout for reg ${reg}`);
}

async function haltCore(memory) {
    await memory.write32(DHCSR, 0xa05f0003);
    for (let i = 0; i < 40; ++i) {
        if ((await memory.read32(DHCSR)) & (1 << 17)) return;
        await delay(1);
    }
    throw new Error("Core did not halt");
}

async function resetAndHalt(memory) {
    await memory.write32(DHCSR, 0xa05f0003); /* C_DEBUGEN | C_HALT */
    await memory.write32(DEMCR, 0x01000001); /* TRCENA | VC_CORERESET */
    await memory.write32(AIRCR, 0x05fa0004); /* SYSRESETREQ */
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

async function uploadAndBootAgent(memory, binary) {
    await resetAndHalt(memory);
    const padded = Buffer.alloc((binary.length + 3) & ~3);
    binary.copy(padded);
    await memory.write32Block(AGENT_LOAD, padded, { verify: true });
    await memory.write32Block(MAILBOX_ADDR, Buffer.alloc(64), { verify: false });
    await memory.write32(VTOR, AGENT_LOAD);
    await writeReg(memory, 13, binary.readUInt32LE(0));
    await writeReg(memory, 15, binary.readUInt32LE(4) & ~1);
    await writeReg(memory, 16, 0x01000000);
    await memory.write32(DHCSR, 0xa05f0001); /* C_DEBUGEN, release C_HALT */
    const deadline = performance.now() + 2000;
    while (performance.now() < deadline) {
        if ((await memory.read32(MAILBOX_ADDR)) === GAF_MAGIC) return;
        await delay(2);
    }
    throw new Error("GPIO/AF resident agent did not publish ready magic");
}

function packCases(cases) {
    const buf = Buffer.alloc(cases.length * 32);
    for (let i = 0; i < cases.length; ++i) {
        const c = cases[i];
        const off = i * 32;
        buf.writeUInt32LE(c.op >>> 0, off + 0);
        buf.writeUInt32LE(c.route >>> 0, off + 4);
        buf.writeUInt32LE(c.p0 >>> 0, off + 8);
        buf.writeUInt32LE(c.p1 >>> 0, off + 12);
        buf.writeUInt32LE(c.p2 >>> 0, off + 16);
        buf.writeUInt32LE(c.p3 >>> 0, off + 20);
        buf.writeUInt32LE(c.expectMask >>> 0, off + 24);
        buf.writeUInt32LE(c.seed >>> 0, off + 28);
    }
    return buf;
}

function unpackResults(buf, count) {
    const out = [];
    for (let i = 0; i < count; ++i) {
        const off = i * 32;
        out.push({
            status: buf.readUInt32LE(off + 0),
            flags: buf.readUInt32LE(off + 4),
            val0: buf.readUInt32LE(off + 8),
            val1: buf.readUInt32LE(off + 12),
            val2: buf.readUInt32LE(off + 16),
            val3: buf.readUInt32LE(off + 20),
            dwtCycles: buf.readUInt32LE(off + 24),
            checksum: buf.readUInt32LE(off + 28)
        });
    }
    return out;
}

async function runBatchOnTarget(memory, sequence, cases, timings) {
    const tStage = performance.now();
    await memory.write32Block(CASES_ADDR, packCases(cases), { verify: false });
    await memory.write32(MAILBOX_ADDR + 20, cases.length);
    await memory.write32(MAILBOX_ADDR + 24, 0);
    await memory.write32(MAILBOX_ADDR + 8, sequence);
    timings.setupMs += performance.now() - tStage;

    const tExec = performance.now();
    const deadline = performance.now() + 5000;
    let ack = 0;
    while (performance.now() < deadline) {
        ack = await memory.read32(MAILBOX_ADDR + 12);
        if (ack === sequence) break;
        await delay(1);
    }
    timings.executionMs += performance.now() - tExec;
    assert.equal(ack, sequence, `Resident batch ${sequence} timed out`);

    const tDrain = performance.now();
    const raw = await memory.readMemory(RESULTS_ADDR, cases.length * 32);
    timings.drainMs += performance.now() - tDrain;
    return unpackResults(raw, cases.length);
}

async function readCapture(probe) {
    const capture = await captureResult(probe);
    assert.equal(capture.state, "done");
    const runs = [];
    for (let offset = 0; offset < capture.count;) {
        const block = await probe.capture.readRle(offset);
        for (const run of block.runs) {
            const previous = runs.at(-1);
            if (previous?.value === run.value) previous.length += run.length;
            else runs.push({ start: offset, ...run });
            offset += run.length;
        }
        assert.equal(offset, block.nextOffset);
    }
    return { sampleHz: capture.sampleHz, runs };
}

function summarizeProbeCapture(c, capture) {
    const runs = capture.runs;
    const totalSamples = runs.reduce((a, r) => a + r.length, 0);
    const mask = c.probeCapture.mask;
    const distinct = [...new Set(runs.map(r => r.value & mask))];
    let edges = 0;
    for (let i = 1; i < runs.length; ++i) {
        if ((runs[i].value & mask) !== (runs[i - 1].value & mask)) ++edges;
    }
    /* Compute dominant high/low run lengths for PWM/clock verification */
    const inner = runs.slice(1, -1);
    const highRuns = inner.filter(r => (r.value & mask) !== 0).map(r => r.length);
    const lowRuns = inner.filter(r => (r.value & mask) === 0).map(r => r.length);
    const median = arr => arr.length ? arr.slice().sort((a, b) => a - b)[arr.length >> 1] : null;
    const summary = {
        sampleHz: capture.sampleHz, totalSamples, runCount: runs.length, edges,
        distinctValues: distinct, medianHighSamples: median(highRuns), medianLowSamples: median(lowRuns)
    };
    /* Wire-level assertion per operation */
    let wireOk = true;
    let wireNote = "observed";
    if (c.op === GAF_OP.TIM_OC) {
        wireOk = edges >= 10;
        wireNote = wireOk ? `PWM edges=${edges}, medHi=${summary.medianHighSamples}, medLo=${summary.medianLowSamples}` : `Insufficient PWM edges (${edges})`;
    } else if (c.op === GAF_OP.USART_TX_CK) {
        const txMask = 1 << c.meta.txBit;
        const txEdges = runs.reduce((acc, r, i) => acc + (i > 0 && ((r.value & txMask) !== (runs[i - 1].value & txMask)) ? 1 : 0), 0);
        let extraOk = true;
        if (c.meta.ckBit !== undefined) {
            const ckMask = 1 << c.meta.ckBit;
            const ckEdges = runs.reduce((acc, r, i) => acc + (i > 0 && ((r.value & ckMask) !== (runs[i - 1].value & ckMask)) ? 1 : 0), 0);
            summary.ckEdges = ckEdges;
            extraOk = ckEdges >= 14;
        }
        if (c.meta.idleBit !== undefined) {
            const idleMask = 1 << c.meta.idleBit;
            const idleEdges = runs.reduce((acc, r, i) => acc + (i > 0 && ((r.value & idleMask) !== (runs[i - 1].value & idleMask)) ? 1 : 0), 0);
            summary.nonRemappedPinEdges = idleEdges;
            extraOk = extraOk && idleEdges === 0;
        }
        wireOk = txEdges >= 2 && extraOk;
        wireNote = `txEdges=${txEdges}${summary.ckEdges !== undefined ? ` ckEdges=${summary.ckEdges}` : ""}${summary.nonRemappedPinEdges !== undefined ? ` idlePinEdges=${summary.nonRemappedPinEdges}` : ""}`;
    } else if (c.op === GAF_OP.SPI1_XFER) {
        const sckMask = 1 << 5;
        const sckEdges = runs.reduce((acc, r, i) => acc + (i > 0 && ((r.value & sckMask) !== (runs[i - 1].value & sckMask)) ? 1 : 0), 0);
        summary.sckEdges = sckEdges;
        wireOk = sckEdges >= (c.meta.dff16 ? 30 : 14);
        wireNote = `sckEdges=${sckEdges}`;
    } else if (c.op === GAF_OP.RCC_MCO) {
        wireOk = edges >= 100;
        wireNote = `mcoEdges=${edges} at ${capture.sampleHz} Hz`;
    } else if (c.op === GAF_OP.GPIO_MODE) {
        const want = c.meta.expectedLevel ? mask : 0;
        wireOk = distinct.includes(want);
        wireNote = `seen=[${distinct.map(v => "0x" + v.toString(16)).join(",")}]`;
    } else if (c.op === GAF_OP.I2C1_PROBE) {
        wireOk = true;
        wireNote = `i2cDistinct=[${distinct.map(v => "0x" + v.toString(16)).join(",")}] edges=${edges}`;
    }
    return { ...summary, wireOk, wireNote };
}

async function executeHardware({ serial, mode, seed, caseId, agentPath, outputPath }) {
    const startedAll = performance.now();
    const timings = { setupMs: 0, executionMs: 0, drainMs: 0, captureMs: 0, replayMs: 0 };
    const matrix = await loadProfileAMatrix();
    const agentBinary = await readFile(agentPath);
    const agentSha256 = sha256(agentBinary);
    const observerImage = await readFile(new URL("../../targets/stm32f103c8/pinout-observer/.wicro/build/firmware.bin", import.meta.url));
    assert.equal(sha256(observerImage), OBSERVER_SHA);

    const plan = generateCampaign({ seed, mode, caseId });
    const probe = await CortexProbe.connect({ serial });
    const memory = new SwdMemory(probe);
    const observations = [];
    let sequence = 1;
    let masterInfo = null, preflight = null, postflight = null, clockSnapshot = null;

    let runError = null;
    try {
        masterInfo = await probe.system.info();
        assert.equal(masterInfo.profile, "blackpill-bluepill-profile-a");
        assert.deepEqual(await activePins(probe), [], "Probe GPIOs must be passive before campaign");
        preflight = await verifyObserver(probe, observerImage);

        const tSetup = performance.now();
        await memory.open({ halfPeriodUs: 2 });
        await probe.gpio.receive(0xffff);
        clockSnapshot = { cr: await memory.read32(0x40021000), cfgr: await memory.read32(0x40021004) };
        timings.setupMs += performance.now() - tSetup;

        /* ── Phase A: Unlocked (target-driven & internal fast batches + RP2350 passive capture) ── */
        const unlockedFast = plan.cases.filter(c => c.phase === "unlocked-fast");
        const unlockedCap = plan.cases.filter(c => c.phase === "unlocked-capture");
        if (unlockedFast.length || unlockedCap.length) {
            const tBoot = performance.now();
            await uploadAndBootAgent(memory, agentBinary);
            timings.setupMs += performance.now() - tBoot;

            for (let off = 0; off < unlockedFast.length; off += 64) {
                const chunk = unlockedFast.slice(off, off + 64);
                const results = await runBatchOnTarget(memory, sequence++, chunk, timings);
                for (let i = 0; i < chunk.length; ++i) {
                    observations.push({ ...chunk[i], target: results[i], probeWire: null });
                }
            }
            for (const c of unlockedCap) {
                const tStage = performance.now();
                await memory.write32Block(CASES_ADDR, packCases([c]), { verify: false });
                await memory.write32(MAILBOX_ADDR + 20, 1);
                await memory.write32(MAILBOX_ADDR + 24, 0);
                timings.setupMs += performance.now() - tStage;

                const tCap = performance.now();
                await probe.capture.start({
                    hz: c.probeCapture.hz, count: c.probeCapture.count, width: 16, mask: c.probeCapture.mask,
                    mode: c.probeCapture.mode ?? 0, pin: c.probeCapture.pin ?? 0
                });
                const seq = sequence++;
                await memory.write32(MAILBOX_ADDR + 8, seq);
                const deadline = performance.now() + 5000;
                let ack = 0;
                while (performance.now() < deadline) {
                    ack = await memory.read32(MAILBOX_ADDR + 12);
                    if (ack === seq) break;
                    await delay(1);
                }
                assert.equal(ack, seq, `Capture case ${c.id} timed out`);
                const cap = await readCapture(probe);
                timings.captureMs += performance.now() - tCap;

                const tDrain = performance.now();
                const [res] = unpackResults(await memory.readMemory(RESULTS_ADDR, 32), 1);
                timings.drainMs += performance.now() - tDrain;
                const wire = summarizeProbeCapture(c, cap);
                observations.push({ ...c, target: res, probeWire: wire });
            }
        }

        /* ── Phase B: Locked Digital Inputs (probe drives via PIO/DMA!) ── */
        const lockedDigital = plan.cases.filter(c => c.phase === "locked-digital");
        if (lockedDigital.length) {
            const tBoot = performance.now();
            await uploadAndBootAgent(memory, agentBinary);
            const [lockRes] = await runBatchOnTarget(memory, sequence++, [{
                op: GAF_OP.GPIO_LOCK, route: 0xffff, p0: 1, p1: 0, p2: 0, p3: 0, expectMask: 0xffff, seed: 0
            }], timings);
            assert.equal(lockRes.status, 0, "Failed to lock digital inputs for Phase B");
            timings.setupMs += performance.now() - tBoot;

            for (const c of lockedDigital) {
                if (c.probeDrive) {
                    const tStage = performance.now();
                    await memory.write32Block(CASES_ADDR, packCases([c]), { verify: false });
                    await memory.write32(MAILBOX_ADDR + 20, 1);
                    await memory.write32(MAILBOX_ADDR + 24, 0);
                    await memory.write32(MAILBOX_ADDR + 8, sequence);
                    timings.setupMs += performance.now() - tStage;

                    const tExec = performance.now();
                    await delay(1);
                    await probe.gpio.driveBatch(c.probeDrive);
                    const deadline = performance.now() + 5000;
                    let ack = 0;
                    while (performance.now() < deadline) {
                        ack = await memory.read32(MAILBOX_ADDR + 12);
                        if (ack === sequence) break;
                        await delay(1);
                    }
                    timings.executionMs += performance.now() - tExec;
                    assert.equal(ack, sequence, `Locked digital case ${c.id} timed out`);
                    sequence++;
                    const tDrain = performance.now();
                    const [res] = unpackResults(await memory.readMemory(RESULTS_ADDR, 32), 1);
                    timings.drainMs += performance.now() - tDrain;
                    observations.push({ ...c, target: res, probeWire: { driven: true, mask: c.probeDrive.mask, events: c.probeDrive.values.length } });
                } else {
                    const [res] = await runBatchOnTarget(memory, sequence++, [c], timings);
                    observations.push({ ...c, target: res, probeWire: null });
                }
            }
        }

        /* ── Phase C: Locked Analog Inputs (GPIO analog IDR=0 + ADC1 TIM3_TRGO scan + DMA1_CH1) ── */
        const lockedAnalog = plan.cases.filter(c => c.phase === "locked-analog");
        if (lockedAnalog.length) {
            const tBoot = performance.now();
            await uploadAndBootAgent(memory, agentBinary);
            const [lockRes] = await runBatchOnTarget(memory, sequence++, [{
                op: GAF_OP.GPIO_LOCK, route: 0xffff, p0: 2, p1: 0, p2: 0, p3: 0, expectMask: 0xffff, seed: 0
            }], timings);
            assert.equal(lockRes.status, 0, "Failed to lock analog inputs for Phase C");
            timings.setupMs += performance.now() - tBoot;

            for (const c of lockedAnalog) {
                const tStage = performance.now();
                await memory.write32Block(CASES_ADDR, packCases([c]), { verify: false });
                await memory.write32(MAILBOX_ADDR + 20, 1);
                await memory.write32(MAILBOX_ADDR + 24, 0);
                await memory.write32(MAILBOX_ADDR + 8, sequence);
                timings.setupMs += performance.now() - tStage;

                const tExec = performance.now();
                await delay(1);
                await probe.gpio.driveBatch(c.probeDrive);
                const deadline = performance.now() + 5000;
                let ack = 0;
                while (performance.now() < deadline) {
                    ack = await memory.read32(MAILBOX_ADDR + 12);
                    if (ack === sequence) break;
                    await delay(1);
                }
                timings.executionMs += performance.now() - tExec;
                assert.equal(ack, sequence, `Locked analog case ${c.id} timed out`);
                sequence++;
                const tDrain = performance.now();
                const [res] = unpackResults(await memory.readMemory(RESULTS_ADDR, 32), 1);
                timings.drainMs += performance.now() - tDrain;
                observations.push({ ...c, target: res, probeWire: { driven: true, mask: c.probeDrive.mask, events: c.probeDrive.values.length } });
            }
        }

        /* Restore ordinary STM32 observer via software reset */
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
                const passiveAfter = await activePins(probe);
                assert.deepEqual(passiveAfter, [], "Probe GPIOs not passive after campaign");
            }
        } finally {
            await probe.close();
        }
    }
    if (runError) throw runError;

    /* Verify A-B-A controls */
    const obsById = new Map(observations.map(o => [o.id, o]));
    const abaChecks = [];
    for (const o of observations) {
        if (o.meta?.abaOf) {
            const orig = obsById.get(o.meta.abaOf);
            const equal = Boolean(orig && orig.target.status === o.target.status &&
                orig.target.val0 === o.target.val0 && orig.target.val1 === o.target.val1 && orig.target.val2 === o.target.val2);
            abaChecks.push({ id: o.id, abaOf: o.meta.abaOf, equal });
        }
    }

    const totalMs = performance.now() - startedAll;
    const uniqueCount = observations.filter(o => !o.meta?.abaOf).length;
    const report = {
        schemaVersion: 1,
        source: "physical",
        recordedAt: new Date().toISOString(),
        generatorVersion: plan.generatorVersion,
        serial, mode, seed, caseId: caseId ?? null,
        agentSha256, observerSha256: OBSERVER_SHA,
        master: masterInfo, clockSnapshot, preflight, postflight,
        throughput: {
            totalCases: observations.length,
            uniqueCases: uniqueCount,
            totalMs: Number(totalMs.toFixed(2)),
            uniqueCasesPerSec: Number((uniqueCount * 1000 / totalMs).toFixed(2)),
            ...Object.fromEntries(Object.entries(timings).map(([k, v]) => [k, Number(v.toFixed(2))]))
        },
        abaControls: { total: abaChecks.length, passed: abaChecks.filter(a => a.equal).length, checks: abaChecks },
        observations
    };
    await writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`);
    console.log(JSON.stringify({
        output: outputPath,
        throughput: report.throughput,
        abaControls: { total: report.abaControls.total, passed: report.abaControls.passed },
        wireFailures: observations.filter(o => o.probeWire && o.probeWire.wireOk === false).map(o => ({ id: o.id, note: o.probeWire.wireNote })),
        targetNonOk: observations.filter(o => o.target.status !== 0 && o.target.status !== (o.meta?.expectStatus ?? 0)).map(o => ({ id: o.id, status: o.target.status })),
        postflight
    }, null, 2));
}

async function executeReplay({ reportPath, agentPath, outputPath, caseId }) {
    const t0 = performance.now();
    const report = JSON.parse(await readFile(reportPath, "utf8"));
    const binary = await readFile(agentPath);
    assert.equal(sha256(binary), report.agentSha256, "Agent binary SHA-256 differs from physical capture");
    const matrix = await loadProfileAMatrix();
    const { emu, wasmSha256 } = await createEmuSession();

    const selected = caseId ? report.observations.filter(o => o.id === caseId) : report.observations;
    assert.ok(selected.length > 0, "No matching observations to replay");

    const results = [];
    const byRoute = new Map();
    const handle = emu.cortex_emu_create();
    assert.ok(handle);
    try {
        for (const obs of selected) {
            const lockedMode = obs.phase === "locked-digital" ? "digital" : obs.phase === "locked-analog" ? "analog" : null;
            const emuRun = runCaseInEmu(emu, binary, obs, { lockedMode, clockSnapshot: report.clockSnapshot, handle });
        const cmp = compareCase(obs, emuRun);
        const wireFailed = obs.probeWire && obs.probeWire.wireOk === false;
        const finalOutcome = wireFailed ? "mismatch" : cmp.outcome;
        const entry = {
            id: obs.id, routeId: obs.routeId, suite: obs.suite, phase: obs.phase,
            outcome: finalOutcome,
            classification: wireFailed ? "harness" : (cmp.classification ?? null),
            differences: cmp.differences ?? null,
            reason: wireFailed ? obs.probeWire.wireNote : (cmp.reason ?? null),
            timing: cmp.timing ?? null,
            minimizeCommand: finalOutcome === "mismatch"
                ? buildMinimizeCommand({ serial: report.serial, mode: report.mode, seed: report.seed, caseId: obs.id, output: `build/gpio-af-min-${obs.id}.json` })
                : null
        };
        results.push(entry);

        const cur = byRoute.get(obs.routeId) ?? { outcome: "match", cases: 0, timingQualified: false };
        cur.cases++;
        if (finalOutcome === "mismatch") cur.outcome = "mismatch";
        else if (finalOutcome === "inconclusive" && cur.outcome !== "mismatch") cur.outcome = "inconclusive";
        if (obs.probeWire?.wireOk && obs.op === GAF_OP.TIM_OC) cur.timingQualified = true;
        byRoute.set(obs.routeId, cur);
        }
    } finally {
        emu.cortex_emu_destroy(handle);
    }

    const replayMs = Number((performance.now() - t0).toFixed(2));
    const counts = {
        match: results.filter(r => r.outcome === "match").length,
        mismatch: results.filter(r => r.outcome === "mismatch").length,
        inconclusive: results.filter(r => r.outcome === "inconclusive").length
    };
    const matrixSummary = summarizeMatrix(matrix, byRoute);
    const out = {
        schemaVersion: 1,
        reportSha256: sha256(await readFile(reportPath)),
        agentSha256: report.agentSha256,
        wasmSha256,
        replayMs,
        casesPerSec: Number((results.length * 1000 / replayMs).toFixed(2)),
        counts,
        firstDivergence: results.find(r => r.outcome === "mismatch") ?? null,
        matrixSummary,
        results
    };
    if (outputPath) await writeFile(outputPath, `${JSON.stringify(out, null, 2)}\n`);
    console.log(JSON.stringify({
        replayMs, casesPerSec: out.casesPerSec, counts,
        firstDivergence: out.firstDivergence,
        matrixOutcomes: matrixSummary.byOutcome
    }, null, 2));
    if (counts.mismatch > 0) process.exitCode = 1;
}

const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
        serial: { type: "string" },
        mode: { type: "string", default: "full" },
        seed: { type: "string", default: "539365893" },
        "case-id": { type: "string" },
        agent: { type: "string", default: "build/gpio-af-agent/agent.bin" },
        output: { type: "string" }
    }
});

const [cmd, inputPath] = positionals;
if (cmd === "run") {
    assert.ok(values.serial && values.output, "Usage: gpio-af-campaign.js run --serial SERIAL --output REPORT.json [--mode smoke|full|held-out] [--seed N] [--case-id ID]");
    await executeHardware({
        serial: values.serial, mode: values.mode, seed: Number(values.seed),
        caseId: values["case-id"] ?? null, agentPath: values.agent, outputPath: values.output
    });
} else if (cmd === "replay") {
    assert.ok(inputPath, "Usage: gpio-af-campaign.js replay REPORT.json [--agent AGENT.bin] [--output REPLAY.json] [--case-id ID]");
    await executeReplay({
        reportPath: inputPath, agentPath: values.agent,
        outputPath: values.output ?? null, caseId: values["case-id"] ?? null
    });
} else {
    throw new Error("Use subcommand 'run' or 'replay'");
}
