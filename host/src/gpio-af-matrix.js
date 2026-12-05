import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const validStatuses = new Set(["already-measured", "newly-testable", "partially-observable", "blocked", "untested"]);
const validDirections = new Set(["input", "output", "bidirectional", "analog"]);
const validScopes = new Set(["single-signal", "protocol"]);

export async function loadProfileAMatrix(matrixUrl = new URL("../targets/profile-a-gpio-af-matrix.json", import.meta.url),
    profileUrl = new URL("../targets/blue-pill-rp2350a.json", import.meta.url)) {
    const matrix = JSON.parse(await readFile(matrixUrl, "utf8"));
    const profile = JSON.parse(await readFile(profileUrl, "utf8"));
    validateMatrix(matrix, profile);
    return matrix;
}

export function validateMatrix(matrix, profile) {
    assert.equal(matrix.schemaVersion, 1);
    assert.equal(matrix.profileId, profile.id);
    assert.equal(matrix.hilLines.length, 16);
    const channelMap = new Map();
    for (const line of matrix.hilLines) {
        const expected = profile.pins[line.channel];
        assert.ok(expected, `Unknown Profile A channel ${line.channel}`);
        assert.equal(line.probePin, expected.probe);
        assert.equal(line.targetPin, expected.target);
        assert.ok(Number.isInteger(line.packagePin) && line.packagePin >= 1 && line.packagePin <= 48);
        assert.ok(!channelMap.has(line.channel), `Duplicate channel ${line.channel}`);
        channelMap.set(line.channel, line);
    }
    const ids = new Set();
    for (const route of matrix.routes) {
        assert.ok(typeof route.id === "string" && route.id.length > 0 && !ids.has(route.id), `Duplicate/invalid route ${route.id}`);
        ids.add(route.id);
        assert.ok(validStatuses.has(route.priorStatus), `Invalid status ${route.priorStatus} on ${route.id}`);
        assert.ok(validDirections.has(route.direction), `Invalid direction ${route.direction} on ${route.id}`);
        assert.ok(validScopes.has(route.scope), `Invalid scope ${route.scope} on ${route.id}`);
        for (const ch of route.channels) assert.ok(channelMap.has(ch), `Route ${route.id} references unknown channel ${ch}`);
        if (route.priorStatus === "blocked") {
            assert.ok(typeof route.blocker === "string" && route.blocker.length > 0, `Blocked route ${route.id} needs a blocker`);
            assert.equal(route.suite, null, `Blocked route ${route.id} should not assign a suite`);
        }
    }
    return matrix;
}

export function summarizeMatrix(matrix, resultsByRoute = new Map()) {
    const byPriorStatus = Object.fromEntries([...validStatuses].map(s => [s, 0]));
    const byOutcome = { match: 0, timingQualified: 0, mismatch: 0, inconclusive: 0, blocked: 0, untested: 0 };
    const perRoute = [];
    for (const route of matrix.routes) {
        byPriorStatus[route.priorStatus]++;
        const res = resultsByRoute.get(route.id);
        let outcome = route.priorStatus === "blocked" ? "blocked" : "untested";
        if (res) {
            outcome = res.outcome;
            if (outcome === "match") byOutcome.match++;
            else if (outcome === "mismatch") byOutcome.mismatch++;
            else if (outcome === "inconclusive") byOutcome.inconclusive++;
            else if (outcome === "blocked") byOutcome.blocked++;
            else byOutcome.untested++;
            if (res.timingQualified) byOutcome.timingQualified++;
        } else {
            byOutcome[outcome]++;
        }
        perRoute.push({
            id: route.id,
            peripheral: route.peripheral,
            signal: route.signal,
            channels: route.channels,
            scope: route.scope,
            priorStatus: route.priorStatus,
            outcome,
            timingQualified: Boolean(res?.timingQualified),
            cases: res?.cases ?? 0,
            blocker: res?.blocker ?? route.blocker ?? null
        });
    }
    return {
        totalRoutes: matrix.routes.length,
        byPriorStatus,
        byOutcome,
        perRoute
    };
}
