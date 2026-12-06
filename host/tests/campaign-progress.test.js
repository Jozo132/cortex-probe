import assert from "node:assert/strict";
import test from "node:test";
import { createCampaignProgress } from "../src/campaign-progress.js";
import { runInstallCommand } from "../src/install.js";

test("reports delayed and timed-out trials without refreshing the device response or deadline", () => {
    let time = 0;
    const lines = [];
    const progress = createCampaignProgress({ now: () => time, write: line => lines.push(line) });
    try {
        progress.plan(2);
        progress.begin();
        progress.complete("seed 42 | PASS");
        progress.plan(4);
        progress.begin();
        progress.phase("waiting for fixture result", 45000);
        progress.response();
        time = 14999;
        progress.heartbeat();
        assert.equal(lines.length, 4);
        time = 15000;
        progress.heartbeat();
        time = 30000;
        progress.heartbeat();
        time = 45000;
        progress.failure(new Error("SRAM agent execution timeout"));
        progress.phase("restoring scratch SRAM and observer");
        assert.deepEqual(lines.slice(4), [
            "[00:15] Trial 2/4 waiting for fixture result | last device response 15 s ago | deadline in 30 s\n",
            "[00:30] Trial 2/4 waiting for fixture result | last device response 30 s ago | deadline in 15 s\n",
            "[00:45] Trial 2/4 waiting for fixture result failed: SRAM agent execution timeout | last completed trial 1/4\n",
            "[00:45] Trial 2/4 restoring scratch SRAM and observer\n"
        ]);
    } finally { progress.close(); }
});

test("installer subprocess preserves captured stdout and enforces its own timeout", async () => {
    const options = { cwd: process.cwd(), capture: true, timeoutMs: 5000 };
    let hostTimerRan = false;
    const timer = setTimeout(() => { hostTimerRan = true; }, 0);
    try {
        assert.equal(await runInstallCommand(process.execPath, ["-e", "console.log('captured')"], options), "captured\n");
        assert.ok(hostTimerRan);
    } finally { clearTimeout(timer); }
    await assert.rejects(runInstallCommand(process.execPath, ["-e", "setInterval(() => {}, 1000)"],
        { ...options, timeoutMs: 30 }), /timed out after 30 ms/);
});