import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adcStatusReference, executeAdcSoftwareTrigger, validateExperiment } from "./experiment.js";
import { stm32f103AdcBackend } from "./stm32f103-adc.js";

export async function replayAdcStatus(wasm, evidence) {
    const reference = adcStatusReference(evidence);
    const input = evidence.samples[0].data;
    assert.ok(evidence.samples.every(({ data }) => data === input), "Expected a uniform recorded ADC input");
    const { instance: { exports: emu } } = await WebAssembly.instantiate(wasm, { env: { cortex_emu_custom_v1: () => 0 } });
    emu.initialize();
    const handle = emu.cortex_emu_create();
    assert.ok(handle);
    try {
        emu.cortex_emu_configure(handle, 2, 0x08000000, 65536, 0x20000000, 20480, 8000000);
        assert.equal(emu.cortex_emu_set_device(handle, 4), 0);
        assert.equal(emu.cortex_emu_load_device_profile(handle), 0);
        emu.cortex_emu_reset(handle);
        emu.cortex_emu_set_adc_value(handle, input);
        return await executeAdcSoftwareTrigger(stm32f103AdcBackend({
            read32: address => emu.cortex_emu_read32(handle, address) >>> 0,
            write32: (address, value) => emu.cortex_emu_write32(handle, address, value),
        }, { settle: () => {} }), reference);
    } finally {
        emu.cortex_emu_destroy(handle);
    }
}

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