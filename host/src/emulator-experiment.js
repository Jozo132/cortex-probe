import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateExperiment } from "./experiment.js";

export async function executeMailbox(executable, image, experiments) {
    assert.ok(experiments.length && experiments.length <= 4096);
    const words = [0x43504433, experiments.length];
    for (const experiment of experiments) {
        const { operation, args, upload = [], result, setup = 0, stimulus, captureTicks = 0 } = validateExperiment(experiment);
        words.push(operation, ...args, upload.length, result.offset, result.words, setup,
            stimulus?.mask ?? 0, stimulus?.events.length ?? 0, captureTicks, ...upload, ...(stimulus?.events.flat() ?? []));
    }
    const vector = Buffer.alloc(words.length * 4);
    for (const [index, word] of words.entries()) vector.writeUInt32LE(word, index * 4);
    const temp = await mkdtemp(join(tmpdir(), "cortex-probe-mailbox-"));
    try {
        const imagePath = join(temp, "target.bin"), vectorPath = join(temp, "commands.bin");
        await writeFile(imagePath, image);
        await writeFile(vectorPath, vector);
        const result = spawnSync(executable, [imagePath, "--mailbox", vectorPath], { encoding: "utf8", timeout: 60000, maxBuffer: 8 << 20 });
        if (result.error) throw result.error;
        assert.equal(result.status, 0, result.stderr);
        const rows = result.stdout.trim().split("\n").map(line => line.split(" ").map(Number));
        assert.equal(rows.length, experiments.length);
        for (const [index, row] of rows.entries()) {
            assert.equal(row[0], index);
            const base = 5 + experiments[index].result.words;
            if (experiments[index].captureTicks) {
                assert.ok(row.length > base && row.length <= base + 1 + Math.ceil(240000 / experiments[index].captureTicks));
            } else assert.equal(row.length, base);
            assert.ok(row.every(word => Number.isInteger(word) && word >= 0 && word <= 0xffffffff));
        }
        return rows;
    } finally {
        await rm(temp, { recursive: true, force: true });
    }
}