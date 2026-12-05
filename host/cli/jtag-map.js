import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { sha256 } from "../src/jtag-discovery.js";
import { inferFixture, planFixture, scoreFixture } from "../src/jtag-inference.js";

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    output: { type: "string" }, reference: { type: "string" }, "map-sha256": { type: "string" },
    channels: { type: "string" }, seed: { type: "string" }
} });
const [command, input] = positionals;
assert.ok(values.output, "Supply a new --output path");
let result;
if (command === "plan") {
    assert.ok(values.channels, "Specify --channels D0,D1,...");
    result = planFixture(values.channels.split(","), Number(values.seed));
} else if (command === "infer") {
    assert.ok(!values.reference, "Inference cannot read a reference map");
    const bytes = await readFile(input);
    result = { ...inferFixture(JSON.parse(bytes)), inputSha256: sha256(bytes) };
} else {
    assert.equal(command, "score", "Use plan, infer, or score");
    assert.match(values["map-sha256"] ?? "", /^[a-f0-9]{64}$/, "Supply the independently recorded map hash");
    const frozen = await readFile(input);
    assert.equal(sha256(frozen), values["map-sha256"], "Frozen map hash does not match");
    const reference = await readFile(values.reference);
    result = { ...scoreFixture(JSON.parse(frozen), JSON.parse(reference)),
        mapSha256: sha256(frozen), referenceSha256: sha256(reference) };
}
const bytes = Buffer.from(`${JSON.stringify(result, null, 2)}\n`);
await writeFile(values.output, bytes, { flag: "wx" });
console.log(JSON.stringify({ output: values.output, sha256: sha256(bytes), counts: result.counts }));