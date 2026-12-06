#!/usr/bin/env node
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { CortexProbe } from "../src/index.js";
import { validateBenchProvision } from "../src/bench-provision.js";

const { values } = parseArgs({ options: {
    serial: { type: "string" }, report: { type: "string" }, backup: { type: "string" },
    recovery: { type: "string" }, "recovery-sha256": { type: "string" },
    "confirm-original-recovery": { type: "boolean" }, "confirm-offline-verification": { type: "boolean" },
    "confirm-provision": { type: "boolean" }, vid: { type: "string", default: "1209" }, pid: { type: "string", default: "0001" }
} });
assert.ok(values.serial && values.report && values.backup && values.recovery && values["recovery-sha256"],
    "Provide --serial, --report, --backup, --recovery and --recovery-sha256");
assert.ok(values["confirm-original-recovery"] && values["confirm-offline-verification"] && values["confirm-provision"],
    "Explicitly confirm the original recovery image, offline verification and provisioning");
const report = JSON.parse(await readFile(values.report, "utf8"));
const evidence = validateBenchProvision(report, await readFile(values.backup), await readFile(values.recovery),
    values["recovery-sha256"], values.serial);
const probe = await CortexProbe.connect({ serial: values.serial, vid: values.vid, pid: values.pid });
try {
    const identity = await probe.system.info();
    assert.equal(identity.buildId, report.expectedBuildId, "The running firmware differs from the verified installer report");
    assert.equal(identity.profile, report.profile, "The running profile differs from the verified installer report");
    await probe.safety.observe(15000);
    await probe.request(0x0678, evidence, { timeoutMs: 120000 });
    console.log("Bench region provisioned; no module was loaded or started.");
} finally { await probe.close(); }