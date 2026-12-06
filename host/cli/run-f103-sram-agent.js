import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runSramAgent } from "../src/stm32-sram-runner.js";
import { withCampaignProgress } from "../src/campaign-progress.js";

const [serial, expectedUid, directory, expectedAgentSha256, seedText, output, modeText = "dma", ...extra] = process.argv.slice(2);
assert.ok(serial && expectedUid && directory && expectedAgentSha256 && seedText && output && !extra.length,
    "Usage: run-f103-sram-agent.js SERIAL UID AGENT_DIR AGENT_SHA256 SEED OUTPUT [dma|tim2]");
const seed = Number(seedText);
assert.ok(["dma", "tim2"].includes(modeText), "Unknown experiment mode");
const mode = modeText === "dma" ? 1 : 2;
assert.ok(Number.isInteger(seed) && (mode === 1 ? seed > 0 : seed === 0) && seed <= 0xffffffff,
    "Use a nonzero uint32 DMA seed or zero for TIM2");
const cases = mode === 1 ? [[1, 1], [2, 2], [4, 1], [31, 2], [64, 1], [127, 2], [255, 1], [256, 2]] :
    [[8, 1], [9, 2], [64, 2], [255, 2], [1024, 1], [2048, 1], [4096, 1], [8192, 1]];
const symbols = new Map(execFileSync("arm-none-eabi-nm", ["-n", join(directory, "agent.elf")], { encoding: "utf8" })
    .split("\n").map(line => line.match(/^([0-9a-f]+) \w (_agent_\w+)$/)).filter(Boolean)
    .map(([, address, name]) => [name, Number.parseInt(address, 16)]));
const symbol = name => {
    assert.ok(symbols.has(`_agent_${name}`), `Missing agent symbol ${name}`);
    return symbols.get(`_agent_${name}`);
};
const resultAddress = symbol("result_start");
const addresses = {
    loadAddress: symbol("vector_start"), vectorAddress: symbol("vector_start"),
    entryAddress: symbol("entry") | 1, returnTrapAddress: symbol("return_trap") | 1,
    bssStart: symbol("bss_start"), bssLength: symbol("bss_end") - symbol("bss_start"),
    stackBottom: symbol("stack_bottom"), stackPointer: symbol("stack_top"),
    resultAddress, resultLength: symbol("result_end") - resultAddress,
    completionAddress: resultAddress, completionValue: 0x5352414d,
};
assert.equal(addresses.resultLength, 512);
const request = Buffer.alloc(addresses.resultLength);
[0, 1, 512, 1, 0, 0, mode, seed, 0, cases.length, 8000000, 1, ...cases.flat()]
    .forEach((value, index) => request.writeUInt32LE(value, index * 4));
const image = await readFile(join(directory, "agent.bin"));
const observerImage = await readFile(new URL("../../targets/stm32f103c8/pinout-observer/.wicro/build/firmware.bin", import.meta.url));
const quietMs = 100;
const capture = await withCampaignProgress(progress => runSramAgent({ progress, serial, expectedUid, image, expectedAgentSha256, observerImage,
    observerSha256: "9f6693551c9402a870e25bb608e7eb7c26ee9b3343057d23c924d1ed8dd75375",
    addresses, request, quietMs }));
const { result, ...metadata } = capture;
const fields = ["effectiveSeed", "itemCount", "repetitions", "status", "flags", "measurementOverheadCycles",
    "primaryCycles", "secondaryCycles", "expectedChecksum", "forwardChecksum", "reverseChecksum", "timerTicks"];
const report = { schemaVersion: 1, source: "physical", recordedAt: new Date().toISOString(),
    serial, seed, prng: "xorshift32-v1", mode: modeText, quietMs, addresses, ...metadata,
    state: result.readUInt32LE(16), status: result.readUInt32LE(20),
    results: cases.map(([itemCount, repetitions], index) => ({ index, parameters: { itemCount, repetitions },
        ...Object.fromEntries(fields.map((name, field) => [name, result.readUInt32LE(112 + index * 48 + field * 4)])),
    })), rawMailbox: result.toString("base64") };
await writeFile(output, `${JSON.stringify(report, null, 2)}\n`, { flag: "wx" });
console.log(JSON.stringify({ output, status: report.status, cases: report.results.length, cleanup: report.cleanup, upload: report.upload }));
process.exitCode = report.state === 2 && report.status === 0 && report.results.every(entry => entry.status === 0) ? 0 : 1;