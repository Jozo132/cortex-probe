#!/usr/bin/env node
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { analyzeSramObservations } from "../src/sram-analysis.js";

const [physicalPath, modelPath, reportPath, ...extra] = process.argv.slice(2);
assert.ok(physicalPath && modelPath && reportPath && extra.length === 0,
    "Usage: analyze-sram-observations.js PHYSICAL.json MODEL.json REPORT.json");

const [physicalBytes, modelBytes] = await Promise.all([readFile(physicalPath), readFile(modelPath)]);
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const physical = JSON.parse(physicalBytes);
const model = JSON.parse(modelBytes);
const report = analyzeSramObservations(physical, model, {
    physical: digest(physicalBytes),
    model: digest(modelBytes),
});

await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, { flag: "wx" });
console.log(JSON.stringify({ outcome: report.outcome, counts: report.counts, firstDivergence: report.firstDivergence,
    summarySha256: report.integrity.summarySha256, reportPath }, null, 2));
if (report.outcome !== "match") process.exitCode = 1;