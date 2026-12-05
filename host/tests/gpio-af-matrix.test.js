import assert from "node:assert/strict";
import test from "node:test";
import { loadProfileAMatrix, summarizeMatrix } from "../src/gpio-af-matrix.js";

test("Profile A GPIO/AF matrix validates against board descriptor and accounts for all 16 HIL lines", async () => {
    const matrix = await loadProfileAMatrix();
    assert.equal(matrix.hilLines.length, 16);
    assert.ok(matrix.routes.length >= 40);
    const covered = new Set(matrix.routes.flatMap(r => r.channels));
    for (let i = 0; i < 16; ++i) assert.ok(covered.has(`D${i}`), `Missing D${i} in matrix`);
    const summary = summarizeMatrix(matrix);
    assert.equal(summary.totalRoutes, matrix.routes.length);
    assert.ok(summary.byPriorStatus["newly-testable"] >= 20);
    assert.equal(summary.byOutcome.blocked, summary.byPriorStatus.blocked);
});
