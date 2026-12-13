import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseMacroV3 } from "../src/macro-v3.js";
import { crc32 } from "../src/wire.js";
import { CortexProbe } from "../src/probe.js";

function packageWith(first, second) {
    const header = 104;
    const data = Buffer.alloc(header + 2);
    data.write("MAC3");
    data.writeUInt16LE(3, 4);
    data.writeUInt16LE(8, 6);
    data.writeUInt32LE(0x20010000, 8);
    data.writeUInt32LE(1, 12);
    data.write("simulation", 16);
    data.writeUInt32LE(2, 32);
    data.writeUInt32LE(crc32(data.subarray(header)), 48);
    data[52] = 2;
    data.writeUInt32LE(4, 56);
    data.writeUInt32LE(header, 60);
    data.write("first", 64);
    data.writeUInt32LE(first, 80);
    data.write("second", 84);
    data.writeUInt32LE(second, 100);
    return data;
}

test("HIL manifests require named inputs and outputs", () => {
    const schema = parseMacroV3(packageWith(1, 4));
    assert.equal(schema.capability, 8);
    assert.deepEqual(schema.endpoints, ["first", "second"]);
    assert.deepEqual(schema.endpointDirections, ["input", "output"]);
    for (const [first, second] of [[1, 1], [4, 4], [1, 2], [0, 4]]) {
        assert.throws(() => parseMacroV3(packageWith(first, second)), /endpoint|input and output/);
    }
});

test("HIL packer validates mixed endpoints in an ARM ELF", context => {
    const toolchain = spawnSync("arm-none-eabi-gcc", ["--version"]);
    if (toolchain.error?.code === "ENOENT") return context.skip("arm-none-eabi-gcc not installed");
    assert.equal(toolchain.status, 0, String(toolchain.stderr));
    const root = fileURLToPath(new URL("../../", import.meta.url));
    const directory = mkdtempSync(join(tmpdir(), "probe-hil-"));
    const elf = join(directory, "module.elf"), manifest = join(directory, "manifest.json"), output = join(directory, "module.bin");
    const schema = { name: "simulation", version: 1, capture: "hil", maxSamples: 4,
        endpoints: [{ name: "sense", direction: "input" }, { name: "drive", direction: "output" }] };
    try {
        const built = spawnSync("arm-none-eabi-gcc", ["-Ifirmware", "-Os", "-mcpu=cortex-m33", "-mthumb", "-mfloat-abi=soft",
            "-ffreestanding", "-ffunction-sections", "-fdata-sections", "-nostdlib",
            "-Wl,-T,firmware/macro/module-v3.ld,--defsym,MACRO_BASE=0x20010000", "-o", elf, "tests/macro_v3_fixture.c"],
        { cwd: root, encoding: "utf8" });
        assert.equal(built.status, 0, built.stderr);
        const pack = () => spawnSync(process.execPath, ["host/tools/pack-macro-v3.mjs", elf, output, "0x20010000", manifest],
            { cwd: root, encoding: "utf8" });
        writeFileSync(manifest, JSON.stringify(schema));
        const packed = pack();
        assert.equal(packed.status, 0, packed.stderr);
        const parsed = parseMacroV3(readFileSync(output));
        assert.deepEqual(parsed.endpoints, ["sense", "drive"]);
        assert.deepEqual(parsed.endpointDirections, ["input", "output"]);
        schema.endpoints[1].direction = "input";
        writeFileSync(manifest, JSON.stringify(schema));
        assert.notEqual(pack().status, 0);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});

test("HIL SDK binds endpoints and validates status", async () => {
    const probe = new CortexProbe({ onData() {}, onDisconnect() {}, async write() {}, async close() {} });
    probe.macros.describeV3 = async () => parseMacroV3(packageWith(1, 4));
    const calls = [];
    probe.request = async (command, data) => {
        calls.push({ command, data: Buffer.from(data) });
        if (command === 0x0662) return Buffer.from([7, 0, 0, 0]);
        if (command === 0x0646) return Buffer.alloc(0);
        const reply = Buffer.alloc(39);
        reply[0] = 1;
        reply.writeUInt32LE(5, 5);
        reply.writeUInt32LE(10, 9);
        reply.writeBigUInt64LE(3n, 17);
        reply.writeBigUInt64LE(1000n, 27);
        reply.writeUInt16LE(2, 35);
        reply.writeUInt16LE(4, 37);
        return reply;
    };
    const options = { bindings: { first: 1, second: 2 }, parameters: {}, periodUs: 10, durationUs: 500 };
    assert.equal(await probe.macros.startV3(options), 7);
    assert.equal(calls[0].command, 0x0662);
    assert.equal(calls[0].data.readUInt32LE(0), 10);
    assert.equal(calls[0].data.readUInt32LE(14), 500);
    assert.deepEqual([...calls[0].data.subarray(12, 14)], [1, 2]);
    assert.deepEqual(await probe.macros.poll(7), { state: "running", result: 0, samplesProcessed: 5,
        error: "none", releaseFailed: false, overruns: 0, periodUs: 10, maxLatencyUs: 3n,
        inputMask: 2, outputMask: 4, deadlineUs: 1000n });
    await probe.macros.stop(7);
    assert.equal(calls[2].command, 0x0646);
    await assert.rejects(probe.macros.startV3({ ...options, bindings: { first: 1, second: 1 } }), RangeError);
});