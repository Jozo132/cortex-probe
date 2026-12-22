import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { CortexProbe, openN76e003Ocd } from "../src/index.js";
import { N76e003Icp } from "../src/debug/n76e003.js";
import { EmuMachine } from "../../tools/cortex-emu/wasm/emu_machine.mjs";

const [serial, count = "270", wasm = new URL("../../tools/cortex-emu/wasm/dist/cortex_emu.wasm", import.meta.url)] = process.argv.slice(2);
const steps = Number(count);
if (!serial || process.argv.length > 5 || !Number.isSafeInteger(steps) || steps < 1) {
    throw new Error("Usage: node host/cli/n76e003-differential.js <probe-serial> [steps] [wasm]");
}
const { instance } = await WebAssembly.instantiate(await readFile(wasm), { env: { cortex_emu_custom_v1: () => 0 } });
const probe = await CortexProbe.connect({ serial });
let machine;

async function readFlash() {
    const target = await N76e003Icp.open(probe);
    try {
        return { config: target.configuration, apromLength: target.flash.length, bytes: await target.readMemory(0, 18 * 1024) };
    } finally { await target.close(); }
}

try {
    const fixture = await probe.system.getFixture();
    const flash = await readFlash();
    machine = EmuMachine.createN76e003(instance.exports, flash.bytes.subarray(0, flash.apromLength));

    const target = await openN76e003Ocd(probe);
    let bytesCompared = 0;
    try {
        const spaces = ["IDATA", "XDATA"];
        const addresses = [0x10000, 0x20000];
        const sizes = [256, 768];
        for (let bank = 0; bank < spaces.length; bank++) {
            const initial = await target.readMemory(spaces[bank], 0, sizes[bank]);
            for (let i = 0; i < initial.length; i++) {
                assert.equal(machine.write(0, addresses[bank] + i, 1, BigInt(initial[i])), 0);
            }
        }
        const names = Array.from({ length: machine.registerCount(0) }, (_, index) => machine.registerInfo(0, index).name);
        for (let index = 0; index <= steps; index++) {
            if (index) {
                await target.step();
                machine.step();
            }
            const values = await target.readRegisters();
            for (const [reg, name] of names.entries()) {
                assert.equal(Number(machine.readRegister(0, reg)), values[name], name + " after step " + index);
            }
        }
        for (let bank = 0; bank < spaces.length; bank++) {
            const actual = await target.readMemory(spaces[bank], 0, sizes[bank]);
            for (let i = 0; i < actual.length; i++) {
                assert.equal(Number(machine.read(0, addresses[bank] + i, 1)), actual[i], spaces[bank] + " address " + i);
            }
            bytesCompared += actual.length;
        }
    } finally { await target.close(); }
    assert.deepEqual(await readFlash(), flash);
    assert.deepEqual(await probe.system.getFixture(), fixture);
    console.log(JSON.stringify({ snapshots: steps + 1, registersPerSnapshot: machine.registerCount(0),
        ramBytesCompared: bytesCompared, flashBytesVerified: flash.bytes.length, fixtureVerified: true }));
} finally {
    machine?.destroy();
    await probe.close();
}
