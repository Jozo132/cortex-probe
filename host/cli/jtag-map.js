import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { sha256 } from "../src/jtag-discovery.js";
import { attachFixture, inferFixture, planFixture, scoreFixture } from "../src/jtag-inference.js";

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    output: { type: "string" }, reference: { type: "string" }, "map-sha256": { type: "string" },
    channels: { type: "string" }, seed: { type: "string" }, runtime: { type: "string" }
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
    const capture = JSON.parse(bytes);
    if (capture.runtimeProfileSha256 !== undefined) assert.match(capture.runtimeProfileSha256, /^[0-9a-f]{64}$/);
    result = { ...inferFixture(capture), inputSha256: sha256(bytes), runtimeProfileSha256: capture.runtimeProfileSha256 };
} else {
    assert.ok(command === "score" || command === "attach", "Use plan, infer, score, or attach");
    assert.match(values["map-sha256"] ?? "", /^[a-f0-9]{64}$/, "Supply the independently recorded map hash");
    const frozen = await readFile(input);
    assert.equal(sha256(frozen), values["map-sha256"], "Frozen map hash does not match");
    if (command === "attach") {
        assert.ok(!values.reference, "Runtime attachment does not read a reference map");
        const runtime = await readFile(values.runtime);
        result = attachFixture(JSON.parse(runtime), JSON.parse(frozen), sha256(runtime), sha256(frozen));
    } else {
        const reference = await readFile(values.reference);
        result = { ...scoreFixture(JSON.parse(frozen), JSON.parse(reference)),
            mapSha256: sha256(frozen), referenceSha256: sha256(reference) };
    }
}
const bytes = Buffer.from(`${JSON.stringify(result, null, 2)}\n`);
await writeFile(values.output, bytes, { flag: "wx" });
console.log(JSON.stringify({ output: values.output, sha256: sha256(bytes), counts: result.counts }));