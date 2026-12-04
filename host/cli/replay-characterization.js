import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

const [fixturePath, emulator] = process.argv.slice(2);
assert.ok(fixturePath && emulator, "Usage: replay-characterization.js EVIDENCE[.gz] EMULATOR_TEST_EXECUTABLE");
const input = await readFile(fixturePath);
const evidence = JSON.parse(fixturePath.endsWith(".gz") ? gunzipSync(input) : input);
const image = Buffer.from(evidence.targetImage.base64, "base64");
assert.equal(createHash("sha256").update(image).digest("hex"), evidence.targetImage.sha256);
const frames = evidence.frames.filter(frame => frame.suite === "cpu").slice(0, 8);
assert.equal(frames.length, 8);
const words = [0x4350414c];
for (const [operation, frame] of frames.entries()) {
    assert.equal(frame.operation, operation);
    assert.equal(frame.target.status, 1);
    const observed = Buffer.from(frame.results, "base64");
    assert.equal(observed.length, frame.operands.length * 8);
    words.push(frame.operands.length);
    for (const [index, [left, right]] of frame.operands.entries()) {
        words.push(left, right, observed.readUInt32LE(index * 8), observed.readUInt32LE(index * 8 + 4));
    }
}
const vector = Buffer.alloc(words.length * 4);
for (const [index, word] of words.entries()) vector.writeUInt32LE(word, index * 4);
const temp = await mkdtemp(join(tmpdir(), "cortex-probe-replay-"));
try {
    const imagePath = join(temp, "target.bin"), vectorPath = join(temp, "alu.bin");
    await writeFile(imagePath, image);
    await writeFile(vectorPath, vector);
    const result = spawnSync(emulator, [imagePath, vectorPath], { stdio: "inherit" });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
} finally {
    await rm(temp, { recursive: true, force: true });
}