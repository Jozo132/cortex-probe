// @ts-check
"use strict";

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { CortexProbe, ProbeError } from "../src/index.js";
import { ReplayBackend } from "../src/replay.js";
import { captureVcd } from "../src/vcd.js";
import { assessPinoutEvidence, assessPinWalk, decodeStm32F1DebugId, validateBoardPolicy, validateTargetDescriptor } from "../src/targets.js";
import { classifyProbe, classifyResponsiveProbe, executeInstall, preserveUf2Sectors, selectPicotool, validateUf2 } from "../src/install.js";
import { validateBenchProvision } from "../src/bench-provision.js";
import { readFileSync } from "node:fs";
import { crc32, Decoder, encode } from "../src/wire.js";
import { SwdMemory } from "../src/swd.js";
import { createStm32Programmer } from "../src/stm32-programmer.js";
import { busPatterns, checkWaveform, expectedAlu } from "../cli/characterize.js";

/** @typedef {import('../src/wire.js').Packet} Packet */

test("SWD PIO clock is opt-in and capability-gated", async () => {
    const begins = [];
    let supported = true;
    const probe = {
        system: { info: async () => ({ profile: "blackpill-connected" }),
            capabilities: async () => ({ swd: true, swdPioClock: supported }) },
        request: async (/** @type {number} */ command, /** @type {Buffer} */ payload) => {
            if (command === 0x0400) { begins.push(Buffer.from(payload)); throw new Error("begin captured"); }
            throw new Error("unexpected command");
        }
    };
    const memory = new SwdMemory(/** @type {any} */ (probe));
    await assert.rejects(memory.open({ clockHz: 5000000 }), /begin captured/);
    assert.equal(begins[0].length, 12);
    assert.equal(begins[0].readUInt32LE(0), 30000);
    assert.equal(begins[0].readUInt32LE(4), 0);
    assert.equal(begins[0].readUInt32LE(8), 5000000);
    await assert.rejects(memory.open({ clockHz: 999 }), RangeError);
    await assert.rejects(memory.open({ clockHz: 5000001 }), RangeError);
    await assert.rejects(memory.open({ clockHz: 1000, halfPeriodUs: 1 }), RangeError);
    supported = false;
    await assert.rejects(memory.open({ clockHz: 1000 }), /does not support/);
    assert.equal(begins.length, 1);
});

test("characterization patterns are distinct and waveform checks reject unstable settled values", () => {
    const seed = 0x6d2b79f5;
    const { fixed, random } = busPatterns(seed);
    assert.equal(fixed.length, 36);
    assert.equal(random.length, 256);
    assert.equal(new Set([...fixed, ...random]).size, 292);
    assert.deepEqual(busPatterns(seed), { fixed, random });
    assert.throws(() => busPatterns(0), RangeError);
    const values = [0x69c3, 0x69c2, 0x69c3, 0, 0xffff];
    const samples = values.flatMap(value => Array(20).fill(value));
    assert.equal(checkWaveform(samples, values, 20).failures, 0);
    samples[90] = 0xfffe;
    assert.equal(checkWaveform(samples, values, 20).failures, 1);
});

test("ALU oracle covers signed overflow, borrow and shift boundary carry", () => {
    assert.deepEqual(expectedAlu(0, 0x7fffffff, 1), [0x80000000, 0x90000000]);
    assert.deepEqual(expectedAlu(3, 0, 0), [0xffffffff, 0x80000000]);
    assert.deepEqual(expectedAlu(4, 1, 32), [0, 0x60000000]);
    assert.deepEqual(expectedAlu(7, 0x80000001, 32), [0x80000001, 0xa0000000]);
});

test("SWD recovery does not repeat an uncertain write", async () => {
    let failedWrites = 0, selections = 0;
    const probe = { safety: { keepalive: async () => {} }, request: async (/** @type {number} */ command, /** @type {Buffer} */ payload) => {
        if (command === 0x0401) { selections++; return Buffer.alloc(5); }
        const reply = Buffer.alloc(5);
        if (payload[0] === 1 && payload[1] === 0 && payload[2] === 12) { failedWrites++; reply[0] = 3; }
        if (payload[0] === 0 && payload[1] === 1 && payload[2] === 0) reply.writeUInt32LE(0x1ba01477, 1);
        return reply;
    } };
    const memory = new SwdMemory(/** @type {any} */ (probe));
    memory.lastKeepalive = performance.now();
    await assert.rejects(memory.transfer(true, false, 12, 0x1234), /SWD transfer failed/);
    assert.equal(failedWrites, 1);
    assert.equal(selections, 1);
});

test("SWD backs off responding errors without replaying an uncertain write", async () => {
    const speeds = [], probeStatuses = [3, 4, 0];
    let writes = 0, selections = 0;
    const probe = { safety: { keepalive: async () => {} }, request: async (/** @type {number} */ command, /** @type {Buffer} */ payload) => {
        if (command === 0x0405) { speeds.push(payload.readUInt32LE()); return Buffer.alloc(0); }
        if (command === 0x0401) { selections++; return Buffer.alloc(5); }
        const reply = Buffer.alloc(5);
        if (payload[0] === 1 && payload[1] === 0 && payload[2] === 12) { writes++; reply[0] = 3; }
        if (payload[0] === 0 && payload[1] === 1 && payload[2] === 0) {
            reply[0] = probeStatuses.shift() ?? 0;
            if (!reply[0]) reply.writeUInt32LE(0x1ba01477, 1);
        }
        return reply;
    } };
    const memory = new SwdMemory(/** @type {any} */ (probe));
    memory.adaptiveClock = true; memory.clockHz = 1000000; memory.lastKeepalive = performance.now();
    await assert.rejects(memory.transfer(true, false, 12, 0x1234), /SWD transfer failed/);
    assert.deepEqual(speeds, [800000, 640000, 512000]);
    assert.equal(memory.clockHz, 512000);
    assert.equal(memory.clockReductions, 3);
    assert.equal(writes, 1);
    assert.equal(selections, 3);
});

test("SWD stops on no response and limits reductions to five", async () => {
    const speeds = [];
    let status = 8, selections = 0, transfers = 0;
    const probe = { safety: { keepalive: async () => {} }, request: async (/** @type {number} */ command, /** @type {Buffer} */ payload) => {
        if (command === 0x0405) { speeds.push(payload.readUInt32LE()); return Buffer.alloc(0); }
        if (command === 0x0401) { selections++; return Buffer.alloc(5); }
        transfers++;
        return Buffer.from([status, 0, 0, 0, 0]);
    } };
    const memory = new SwdMemory(/** @type {any} */ (probe));
    memory.adaptiveClock = true; memory.clockHz = 1000000; memory.lastKeepalive = performance.now();
    await assert.rejects(memory.transfer(false, true, 0), /SWD transfer failed: 8/);
    assert.equal(transfers, 1);
    assert.equal(selections, 0);
    assert.deepEqual(speeds, []);
    status = 3;
    await assert.rejects(memory.transfer(false, true, 0), AggregateError);
    assert.deepEqual(speeds, [800000, 640000, 512000, 409600, 327680]);
    assert.equal(selections, 5);
    assert.equal(memory.clockReductions, 5);
});

test("SWD memory reads do not retry an unresponsive target", async () => {
    let transfers = 0;
    const probe = { safety: { keepalive: async () => {} }, request: async () => {
        transfers++;
        return Buffer.from([8, 0, 0, 0, 0]);
    } };
    const memory = new SwdMemory(/** @type {any} */ (probe));
    memory.adaptiveClock = true; memory.clockHz = 1000000; memory.lastKeepalive = performance.now();
    await assert.rejects(memory.readMemory(0x08000000, 4), /SWD transfer failed: 8/);
    assert.equal(transfers, 1);
    assert.equal(memory.readRetries, 0);
});

test("SWD releases its lease after an unresponsive open but not after a conflict", async () => {
    let releases = 0, transfers = 0, conflict = false;
    const probe = {
        system: { info: async () => ({ profile: "blackpill-connected" }),
            capabilities: async () => ({ swd: true, swdAdaptiveClock: true }) },
        safety: { release: async () => { releases++; } },
        request: async command => {
            if (command === 0x0400 && conflict) throw new Error("conflict");
            if (command === 0x0402) { transfers++; return Buffer.from([8, 0, 0, 0, 0]); }
            return command === 0x0401 ? Buffer.alloc(5) : Buffer.alloc(0);
        }
    };
    const memory = new SwdMemory(/** @type {any} */ (probe));
    await assert.rejects(memory.open(), /SWD transfer failed: 8/);
    assert.equal(transfers, 1);
    assert.equal(releases, 1);
    await memory.close();
    conflict = true;
    await assert.rejects(memory.open(), /conflict/);
    await memory.close();
    assert.equal(releases, 1);
});

test("SWD batch failure resynchronizes without replaying writes", async () => {
    let batches = 0, selections = 0;
    const probe = { safety: { keepalive: async () => {} }, request: async (/** @type {number} */ command, /** @type {Buffer} */ payload) => {
        if (command === 0x0404) {
            batches++;
            const response = Buffer.alloc(11);
            response[0] = 2;
            response[6] = 3;
            return response;
        }
        if (command === 0x0401) { selections++; return Buffer.alloc(5); }
        const reply = Buffer.alloc(5);
        if (payload[0] === 0 && payload[1] === 1 && payload[2] === 0) reply.writeUInt32LE(0x1ba01477, 1);
        return reply;
    } };
    const memory = new SwdMemory(/** @type {any} */ (probe));
    memory.lastKeepalive = performance.now();
    await assert.rejects(memory.batch([{ ap: true, read: false, address: 4, value: 0x20000000 },
        { ap: true, read: false, address: 12, value: 0x12345678 }]), /batch failed at transaction 1/);
    assert.equal(batches, 1);
    assert.equal(selections, 1);
    assert.equal(memory.recoveries, 1);
});

test("physical CPU fixture retains its exact image and stable observations", async () => {
    const fixture = JSON.parse(readFileSync(new URL("../../evidence/stm32f103/cpu-basic-verified-20261204.json", import.meta.url), "utf8"));
    assert.equal(createHash("sha256").update(Buffer.from(fixture.environment.imageBase64, "base64")).digest("hex"), fixture.firmwareSha256);
    assert.equal(fixture.cleanup, "scratch-and-core-restored-observer-acknowledged");
    assert.equal(fixture.captures.length, 2);
    assert.ok(fixture.observations.every((/** @type {{stable: boolean}} */ observation) => observation.stable));
    assert.deepEqual(await new ReplayBackend(fixture).run({ id: fixture.scenarioId }), fixture);
});

test("SWD flash reads restart after a recovered bad ACK", async () => {
    let fail = true, address = 0, posted = 0, selections = 0;
    const probe = { safety: { keepalive: async () => {} }, request: async (/** @type {number} */ command, /** @type {Buffer} */ payload) => {
        if (command === 0x0401) { selections++; return Buffer.alloc(5); }
        const reply = Buffer.alloc(5), ap = payload[0], read = payload[1], reg = payload[2];
        if (ap && read && reg === 12 && fail) { fail = false; reply[0] = 3; return reply; }
        if (ap && !read && reg === 4) address = payload.readUInt32LE(3);
        if (ap && read && reg === 12) {
            reply.writeUInt32LE(posted, 1);
            posted = address === 0x08000000 ? 0x12345678 : 0xabcdef01;
            address += 4;
        }
        if (!ap && read && reg === 12) reply.writeUInt32LE(posted, 1);
        if (!ap && read && reg === 0) reply.writeUInt32LE(0x1ba01477, 1);
        return reply;
    } };
    const memory = new SwdMemory(/** @type {any} */ (probe));
    memory.lastKeepalive = performance.now();
    assert.equal((await memory.readMemory(0x08000000, 8)).toString("hex"), "7856341201efcdab");
    assert.equal(selections, 1);
});

test("SWD batches preserve posted reads across chunk boundaries", async () => {
    let address = 0, posted = 0, batches = 0;
    const addresses = [];
    const probe = { safety: { keepalive: async () => {} }, request: async (/** @type {number} */ command, /** @type {Buffer} */ payload) => {
        if (command === 0x0402) return Buffer.alloc(5);
        assert.equal(command, 0x0404);
        batches++;
        const reply = Buffer.alloc(1 + payload[0] * 5); reply[0] = payload[0];
        for (let index = 0; index < payload[0]; index++) {
            const offset = 1 + index * 7, ap = payload[offset], read = payload[offset + 1], reg = payload[offset + 2];
            if (ap && !read && reg === 4) {
                address = payload.readUInt32LE(offset + 3);
                addresses.push(address);
            }
            if (ap && read && reg === 12) {
                reply.writeUInt32LE(posted, 2 + index * 5);
                posted = address; address = (address & ~1023) | ((address + 4) & 1023);
            }
            if (!ap && read && reg === 12) reply.writeUInt32LE(posted, 2 + index * 5);
        }
        return reply;
    } };
    const memory = new SwdMemory(/** @type {any} */ (probe));
    memory.batchEnabled = true; memory.lastKeepalive = performance.now();
    const result = await memory.readMemory(0x080003f0, 80);
    for (let index = 0; index < 20; index++) assert.equal(result.readUInt32LE(index * 4), 0x080003f0 + index * 4);
    assert.equal(batches, 3);
    assert.deepEqual(addresses, [0x080003f0, 0x08000400]);
});

test("SWD batched reads reset the address after a partially completed retry", async () => {
    let address = 0, posted = 0, calls = 0;
    const addresses = [];
    const memory = new SwdMemory(/** @type {any} */ ({}));
    memory.batchEnabled = true;
    memory.setCsw = async () => {};
    memory.batch = async operations => {
        calls++;
        assert.ok(operations.length <= 16);
        const values = [];
        for (const operation of operations) {
            if (operation.ap && !operation.read && operation.address === 4) {
                address = operation.value;
                addresses.push(address);
            }
            values.push(posted);
            if (operation.ap && operation.read && operation.address === 12) {
                posted = address;
                address += 4;
                if (calls === 2) throw new Error("partially completed read");
            }
        }
        return values;
    };
    const result = await memory.readMemory(0x08000000, 116);
    for (let index = 0; index < 29; index++) assert.equal(result.readUInt32LE(index * 4), 0x08000000 + index * 4);
    assert.deepEqual(addresses, [0x08000000, 0x08000038]);
    assert.equal(memory.readRetries, 1);
    assert.equal(calls, 4);
});

test("STM32 programmer restricts writes to the observer and permitted controls", async () => {
    const writes = [];
    const memory = { write16: async (/** @type {number} */ address, /** @type {number} */ value) => writes.push([address, value]),
        write32: async (/** @type {number} */ address, /** @type {number} */ value) => writes.push([address, value]) };
    class Base { constructor(/** @type {any} */ options) { this.options = options; } }
    const programmer = createStm32Programmer(Base, /** @type {any} */ (memory), Buffer.alloc(4), () => {});
    const packet = Buffer.alloc(16); packet[0] = 0xf2; packet[1] = 0x48; packet.writeUInt32LE(0x08000000, 2); packet.writeUInt16LE(2, 6);
    await programmer.out(packet); await programmer.out(Buffer.from([0x34, 0x12]));
    assert.deepEqual(writes, [[0x08000000, 0x1234]]);
    await assert.rejects(programmer.write32(0x4002201c, 0), /refused/);
    packet.writeUInt32LE(0x08000004, 2);
    await assert.rejects(programmer.out(packet), /outside/);
});

function link() {
    const decoder = new Decoder();
    /** @type {Packet[]} */
    const requests = [];
    /** @type {(data: Uint8Array) => void} */
    let receive = () => {};
    /** @type {(error?: Error) => void} */
    let disconnect = () => {};
    /** @param {Packet} packet */
    const send = packet => {
        const frame = encode(packet);
        receive(frame.subarray(0, 7));
        receive(frame.subarray(7));
    };
    return {
        requests, send, disconnect: () => disconnect(new Error("unplugged")),
        /** @type {import('../src/index.js').Transport} */
        transport: {
            write: async frame => decoder.feed(frame, packet => {
                if (packet.command === 6) send({ ...packet, flags: 1, payload: Buffer.from([1, 0, 4]) });
                else requests.push(packet);
            }),
            onData: handler => { receive = handler; },
            onDisconnect: handler => { disconnect = handler; },
            close: async () => {}
        }
    };
}

test("installer classifies one exact serial without confusing ROM and application", () => {
    const serial = "CF6088FCDF03D1A3", application = { vid: "1209", pid: "0001" };
    const rom = { vid: "2e8a", pid: "000f", serial };
    const app = { ...application, serial };
    const ports = [{ serial, master: "/dev/a", tunnel: "/dev/b" }];
    assert.equal(classifyProbe([], [], serial, application), "disconnected");
    assert.equal(classifyProbe([rom], [], serial, application), "rom");
    assert.equal(classifyProbe([app], ports, serial, application), "application");
    assert.equal(classifyProbe([app], [], serial, application), "unresponsive");
    assert.throws(() => classifyProbe([rom, app], ports, serial, application), /Ambiguous/);
    assert.throws(() => classifyProbe([], [], "", application), /serial/);
    assert.equal(classifyProbe([{ ...rom, serial: "0000000000000000" }], [], serial, application), "disconnected");
});

test("host runners prefer a USB-capable shared picotool", () => {
    const root = "/project";
    assert.equal(selectPicotool(root, "/custom/tool", undefined, () => { throw new Error("must not probe override"); }), "/custom/tool");
    assert.equal(selectPicotool(root, undefined, undefined, () => true), "/project/build-deps/picotool/picotool");
    assert.equal(selectPicotool(root, undefined, "/shared", () => true), "/shared/picotool/picotool");
    assert.equal(selectPicotool(root, undefined, undefined, () => false), "/project/build/picotool-usb/picotool");
});

test("installer marks a nonresponding or misidentified Master as unresponsive", async () => {
    assert.equal(await classifyResponsiveProbe("application", async () => ({ product: "cortex-probe" })), "application");
    assert.equal(await classifyResponsiveProbe("application", async () => ({ product: "other" })), "unresponsive");
    assert.equal(await classifyResponsiveProbe("application", async () => { throw new Error("timeout"); }), "unresponsive");
    assert.equal(await classifyResponsiveProbe("rom", async () => { throw new Error("must not be called"); }), "rom");
});

test("installer requires backup and verified application before promotion", async () => {
    const calls = [];
    const operations = Object.fromEntries(["enterRom", "inspect", "buildAndTest", "backup", "flash", "reboot", "verify", "promote"]
        .map(name => [name, async () => { calls.push(name); }]));
    operations.detect = async () => "rom";
    await executeInstall(/** @type {any} */ (operations));
    assert.deepEqual(calls, ["inspect", "buildAndTest", "backup", "flash", "reboot", "verify", "promote"]);
    calls.length = 0;
    operations.detect = async () => "application";
    operations.backup = async () => { throw new Error("backup failed"); };
    await assert.rejects(executeInstall(/** @type {any} */ (operations)), /backup failed/);
    assert.deepEqual(calls, ["enterRom", "inspect", "buildAndTest"]);
    calls.length = 0;
    operations.backup = async () => { calls.push("backup"); };
    operations.flash = async () => { throw new Error("flash failed"); };
    await assert.rejects(executeInstall(/** @type {any} */ (operations)), /flash failed/);
    assert.ok(!calls.includes("reboot") && !calls.includes("verify") && !calls.includes("promote"));
    calls.length = 0;
    operations.flash = async () => { calls.push("flash"); };
    operations.verify = async () => { throw new Error("verify failed"); };
    await assert.rejects(executeInstall(/** @type {any} */ (operations)), /verify failed/);
    assert.ok(!calls.includes("promote"));
    calls.length = 0;
    operations.detect = async () => "unresponsive";
    await assert.rejects(executeInstall(/** @type {any} */ (operations)), /unresponsive/);
    assert.deepEqual(calls, []);
});

test("installer rejects malformed or out-of-range UF2 writes", () => {
    const image = Buffer.alloc(512);
    image.writeUInt32LE(0x0a324655, 0); image.writeUInt32LE(0x9e5d5157, 4);
    image.writeUInt32LE(0x2000, 8); image.writeUInt32LE(0x10000000, 12);
    image.writeUInt32LE(256, 16); image.writeUInt32LE(1, 24);
    image.writeUInt32LE(0xe48bff59, 28); image.writeUInt32LE(0x0ab16f30, 508);
    assert.deepEqual(validateUf2(image, 2097152), { blocks: 1, minAddress: 0x10000000, maxAddressExclusive: 0x10000100 });
    image.writeUInt32LE(0x10200000, 12);
    assert.throws(() => validateUf2(image, 4194304), /Unsafe/);
    image.writeUInt32LE(0x10000000, 12); image.writeUInt32LE(0, 28);
    assert.throws(() => validateUf2(image, 2097152), /Unsafe/);
});

test("installer preserves unrelated bytes in touched erase sectors", () => {
    const image = Buffer.alloc(512);
    image.writeUInt32LE(0x0a324655, 0); image.writeUInt32LE(0x9e5d5157, 4);
    image.writeUInt32LE(0x2000, 8); image.writeUInt32LE(0x10000200, 12);
    image.writeUInt32LE(256, 16); image.writeUInt32LE(1, 24);
    image.writeUInt32LE(0xe48bff59, 28); image.writeUInt32LE(0x0ab16f30, 508);
    image.fill(0x5a, 32, 288);
    const backup = Buffer.alloc(2097152, 0xa5);
    const preserved = preserveUf2Sectors(image, backup);
    assert.deepEqual(validateUf2(preserved, backup.length), { blocks: 16, minAddress: 0x10000000, maxAddressExclusive: 0x10001000 });
    for (let block = 0; block < 16; block++) {
        assert.ok(preserved.subarray(block * 512 + 32, block * 512 + 288).every(byte => byte === (block === 2 ? 0x5a : 0xa5)));
    }
    assert.equal(backup[512], 0xa5);
    const sparse = Buffer.concat([image, image]);
    sparse.writeUInt32LE(2, 24);
    sparse.writeUInt32LE(0x10002100, 512 + 12);
    sparse.writeUInt32LE(1, 512 + 20);
    sparse.writeUInt32LE(2, 512 + 24);
    sparse.fill(0x7b, 512 + 32, 512 + 288);
    const sparseOutput = preserveUf2Sectors(sparse, backup);
    assert.deepEqual(validateUf2(sparseOutput, backup.length), { blocks: 32, minAddress: 0x10000000, maxAddressExclusive: 0x10003000 });
    assert.equal(sparseOutput.readUInt32LE(16 * 512 + 12), 0x10002000);
    assert.ok(sparseOutput.subarray(17 * 512 + 32, 17 * 512 + 288).every(byte => byte === 0x7b));
    assert.ok(sparseOutput.subarray(16 * 512 + 32, 16 * 512 + 288).every(byte => byte === 0xa5));
    const partial = Buffer.alloc(4096, 0x66);
    const secondSector = Buffer.from(image);
    secondSector.writeUInt32LE(0x10001200, 12);
    const partialOutput = preserveUf2Sectors(secondSector, partial, backup.length, 0x10001000);
    assert.equal(partialOutput.readUInt32LE(12), 0x10001000);
    assert.ok(partialOutput.subarray(32, 288).every(byte => byte === 0x66));
    assert.ok(partialOutput.subarray(2 * 512 + 32, 2 * 512 + 288).every(byte => byte === 0x5a));
    assert.throws(() => preserveUf2Sectors(secondSector, partial, backup.length, 0x10002000), /does not cover/);
});

test("sector-preserving upgrade and recovery keep bench banks, legacy slots and the occupied flash tail", () => {
    const flash = Buffer.alloc(4 * 1024 * 1024, 0xff);
    flash.fill(0x66, 0x0d9000, 0x1fc000);
    flash.fill(0x55, 0x1fc000, 0x200000);
    flash.fill(0x33, 0x3ff000);
    const protectedBytes = Buffer.from(flash.subarray(0x1fc000, 0x200000));
    const benchBytes = Buffer.from(flash.subarray(0x0d9000, 0x1fc000));
    const occupiedTail = Buffer.from(flash.subarray(0x3ff000));
    const image = Buffer.alloc(512);
    image.writeUInt32LE(0x0a324655, 0); image.writeUInt32LE(0x9e5d5157, 4);
    image.writeUInt32LE(0x2000, 8); image.writeUInt32LE(0x100d8f00, 12);
    image.writeUInt32LE(256, 16); image.writeUInt32LE(1, 24);
    image.writeUInt32LE(0xe48bff59, 28); image.writeUInt32LE(0x0ab16f30, 508);
    const full = preserveUf2Sectors(image, flash);
    const partial = preserveUf2Sectors(image, flash.subarray(0x0d8000, 0x0d9000), flash.length, 0x100d8000);
    assert.deepEqual(partial, full);
    assert.equal(validateUf2(full, flash.length).maxAddressExclusive, 0x100d9000);
    for (const version of [0x19, 0x28]) {
        image.fill(version, 32, 288);
        const payload = preserveUf2Sectors(image, flash);
        flash.fill(0xff, 0x0d8000, 0x0d9000);
        for (let offset = 0; offset < payload.length; offset += 512) {
            payload.copy(flash, payload.readUInt32LE(offset + 12) - 0x10000000, offset + 32, offset + 288);
        }
        assert.equal(flash[0x0d8f00], version);
        assert.deepEqual(flash.subarray(0x0d9000, 0x1fc000), benchBytes);
        assert.deepEqual(flash.subarray(0x1fc000, 0x200000), protectedBytes);
        assert.deepEqual(flash.subarray(0x3ff000), occupiedTail);
    }
    for (const address of [0x100d9000, 0x100dc000, 0x101fc000, 0x101fff00, 0x103ff000]) {
        image.writeUInt32LE(address, 12);
        assert.throws(() => preserveUf2Sectors(image, flash), /Unsafe/);
    }
});

test("bench provisioning requires a fresh verified full backup, blank region and matching recovery", () => {
    const backup = Buffer.alloc(4 * 1024 * 1024, 0xff);
    backup.fill(0x33, 0x3ff000);
    const recovery = Buffer.alloc(512);
    recovery.writeUInt32LE(0x0a324655, 0); recovery.writeUInt32LE(0x9e5d5157, 4);
    recovery.writeUInt32LE(0x2000, 8); recovery.writeUInt32LE(0x10000000, 12);
    recovery.writeUInt32LE(256, 16); recovery.writeUInt32LE(1, 24);
    recovery.writeUInt32LE(0xe48bff59, 28); recovery.writeUInt32LE(0x0ab16f30, 508);
    const hash = data => createHash("sha256").update(data).digest("hex");
    const now = Date.parse("2026-01-02T00:00:00Z"), serial = "0123456789ABCDEF";
    const report = { status: "passed", serial, expectedBuildId: "test", profile: "blackpill-connected",
        finishedAt: new Date(now - 1000).toISOString(), flashSize: { bytes: backup.length },
        verification: { flashReadback: true, internalDiagnostics: { passed: 1 } },
        preflash: { scope: "full-flash", verifiedReadback: true, startAddress: 0x10000000,
            bytes: backup.length, sha256: hash(backup) } };
    assert.equal(validateBenchProvision(report, backup, recovery, hash(recovery), serial, now).toString("hex"), hash(backup));
    assert.throws(() => validateBenchProvision(report, backup, recovery, hash(recovery), "AAAAAAAAAAAAAAAA", now), /backup/);
    assert.throws(() => validateBenchProvision(report, backup, recovery, hash(recovery), serial, now + 7200001), /two hours/);
    assert.throws(() => validateBenchProvision(report, backup, recovery, "0".repeat(64), serial, now), /recovery/);
    report.preflash.scope = "image-sector-span";
    assert.throws(() => validateBenchProvision(report, backup, recovery, hash(recovery), serial, now), /backup/);
    report.preflash.scope = "full-flash";
    backup[0x0db000] = 0;
    report.preflash.sha256 = hash(backup);
    assert.throws(() => validateBenchProvision(report, backup, recovery, hash(recovery), serial, now), /unexplained/);
});

test("Master uses separate commands for RAM and saved macro programs", async () => {
    const probe = new CortexProbe({ onData() {}, onDisconnect() {} });
    const commands = [];
    probe.request = async command => {
        commands.push(command);
        if (command !== 0x0640 && command !== 0x0649) return Buffer.alloc(0);
        const reply = Buffer.alloc(72);
        reply.writeUInt16LE(1, 4);
        if (command === 0x0649) {
            reply.write("MAC1", 8);
            reply.writeUInt16LE(1, 12);
            reply.write("saved", 24);
        }
        return reply;
    };
    assert.deepEqual(await probe.macros.list(), []);
    await probe.macros.save();
    assert.equal((await probe.macros.listSaved())[0].name, "saved");
    await probe.macros.restoreInactive();
    await probe.macros.removeSaved();
    assert.deepEqual(commands, [0x0640, 0x0648, 0x0649, 0x064a, 0x064b]);
});

test("receiver policies round-trip and reject incomplete or malformed checks", async () => {
    const probe = new CortexProbe({ onData() {}, onDisconnect() {} });
    let stored = Buffer.alloc(0);
    probe.request = async (command, payload) => {
        if (command === 0x0124) { stored = payload ?? Buffer.alloc(0); return Buffer.alloc(0); }
        if (command === 0x0125) return stored;
        throw new Error("Unexpected command");
    };
    const policy = { channels: 3, checks: [
        { kind: "identity", channels: 0, address: 0x1000, mask: 0xff, expected: 0x42 },
        { kind: "input", channels: 3, address: 0x1004, mask: 0xff, expected: 0x44 },
        { kind: "protection", channels: 3, address: 0x1008, mask: 3, expected: 3 },
    ] };
    await probe.system.setReceiverPolicy(policy);
    assert.deepEqual(await probe.system.getReceiverPolicy(), policy);
    await assert.rejects(probe.system.setReceiverPolicy({ ...policy, checks: policy.checks.slice(0, 2) }), /cover/);
    await assert.rejects(probe.system.setReceiverPolicy({ ...policy, checks: [
        ...policy.checks.slice(0, 2), { ...policy.checks[2], address: 0x1009 },
    ] }), /Invalid/);
    assert.deepEqual(await probe.system.getReceiverPolicy(), policy);
    await probe.system.setReceiverPolicy(null);
    assert.equal(await probe.system.getReceiverPolicy(), null);
});

test("STM32F1 debug ID decoding preserves raw supplied evidence", () => {
    assert.deepEqual(decodeStm32F1DebugId(0x10010410), {
        raw: 0x10010410, deviceId: 0x410, revisionId: 0x1001, reservedBits: 0, authenticity: "unverified"
    });
    assert.deepEqual(decodeStm32F1DebugId(0xffffffff), {
        raw: 0xffffffff, deviceId: 0xfff, revisionId: 0xffff, reservedBits: 15, authenticity: "unverified"
    });
    for (const invalid of [-1, 0x100000000, 1.5, NaN]) assert.throws(() => decodeStm32F1DebugId(invalid), RangeError);
});

test("pinout evidence rejects missing, mismatched and ambiguous observations", () => {
    const policy = JSON.parse(readFileSync(new URL("../targets/blue-pill-rp2350a.json", import.meta.url), "utf8"));
    const evidence = {
        schemaVersion: 1, source: "synthetic", recordedAt: "synthetic", profile: policy.id,
        probeSerial: "synthetic", probeFirmwareSha256: "a".repeat(64),
        targetIdentity: "unknown", targetFirmware: "unknown", supplyConditions: "synthetic",
        observations: Object.entries(policy.pins).flatMap(([signal, pin]) =>
            (signal.startsWith("D") ? ["continuity", "low", "high"] : ["continuity", "functional"]).map(kind => ({
                signal, kind, probe: pin.probe, observedTarget: pin.target, result: "pass", method: "synthetic",
                stimulus: "synthetic", targetState: "synthetic", raw: "synthetic"
            })))
    };
    assert.deepEqual(assessPinoutEvidence(policy, evidence), { complete: true, issues: [] });
    const cli = fileURLToPath(new URL("../cli/cortex-probe.js", import.meta.url));
    const run = input => spawnSync(process.execPath, [cli, "pinout-evidence", "-"], { input: JSON.stringify(input), encoding: "utf8" });
    const complete = run(evidence);
    assert.equal(complete.status, 0, complete.stderr);
    assert.deepEqual(JSON.parse(complete.stdout), { complete: true, issues: [], source: "synthetic", physicalVerification: false, targetOperationsAuthorized: false });
    const missing = structuredClone(evidence);
    missing.observations.pop();
    assert.equal(assessPinoutEvidence(policy, missing).complete, false);
    const incomplete = run(missing);
    assert.equal(incomplete.status, 1, incomplete.stderr);
    assert.equal(JSON.parse(incomplete.stdout).complete, false);
    const crossed = structuredClone(evidence);
    crossed.observations[0].observedTarget = "PA1";
    assert.equal(assessPinoutEvidence(policy, crossed).complete, false);
    const duplicate = structuredClone(evidence);
    duplicate.observations.push(duplicate.observations[0]);
    assert.equal(assessPinoutEvidence(policy, duplicate).complete, false);
    const unknown = structuredClone(evidence);
    unknown.observations.push({ signal: "unexpected" });
    assert.equal(assessPinoutEvidence(policy, unknown).complete, false);
    assert.throws(() => assessPinoutEvidence(policy, { ...evidence, profile: "other" }), /metadata/);
    assert.throws(() => assessPinoutEvidence(policy, { ...evidence, source: "unknown" }), /metadata/);
    const incompletePolicy = structuredClone(policy);
    delete incompletePolicy.pins.D3;
    assert.throws(() => assessPinoutEvidence(incompletePolicy, evidence), /mapping/);
});

test("pin walk checks raw STM32 snapshots for crossed and shorted data pins", () => {
    const policy = JSON.parse(readFileSync(new URL("../targets/blue-pill-rp2350a.json", import.meta.url), "utf8"));
    const walk = { schemaVersion: 1, source: "synthetic", profile: policy.id,
        observations: Array.from({ length: 16 }, (_, index) => {
            const signal = `D${index}`, pin = policy.pins[signal], bit = Number(pin.target.slice(2));
            return { signal, probe: pin.probe, low: { gpioA: 0, gpioB: 0 },
                high: { gpioA: pin.target[1] === "A" ? 1 << bit : 0, gpioB: pin.target[1] === "B" ? 1 << bit : 0 } };
        }) };
    assert.deepEqual(assessPinWalk(policy, walk), { complete: true, issues: [] });
    const cli = fileURLToPath(new URL("../cli/cortex-probe.js", import.meta.url));
    const run = input => spawnSync(process.execPath, [cli, "pinout-walk", "-"], { input: JSON.stringify(input), encoding: "utf8" });
    const result = run(walk);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { complete: true, issues: [], source: "synthetic", physicalVerification: false, targetOperationsAuthorized: false });
    const crossed = structuredClone(walk);
    crossed.observations[0].high.gpioA = 2;
    assert.equal(assessPinWalk(policy, crossed).complete, false);
    assert.equal(run(crossed).status, 1);
    const shorted = structuredClone(walk);
    shorted.observations[0].high.gpioA = 3;
    assert.equal(assessPinWalk(policy, shorted).complete, false);
    const stuck = structuredClone(walk);
    stuck.observations[0].low.gpioA = 1;
    assert.equal(assessPinWalk(policy, stuck).complete, false);
    const missing = structuredClone(walk);
    missing.observations.pop();
    assert.equal(assessPinWalk(policy, missing).complete, false);
    const invalid = structuredClone(walk);
    invalid.observations[0].low.gpioA = 0x10000;
    assert.equal(assessPinWalk(policy, invalid).complete, false);
    const duplicate = structuredClone(walk);
    duplicate.observations.push(duplicate.observations[0]);
    assert.equal(assessPinWalk(policy, duplicate).complete, false);
    const baseline = structuredClone(walk);
    baseline.observations[0].low.gpioB = 0x80;
    baseline.observations[0].high.gpioB = 0x80;
    assert.equal(assessPinWalk(policy, baseline).complete, true);
    const floating = structuredClone(walk);
    floating.idle = "floating";
    floating.observations[0].high.gpioB = 0xffff;
    assert.deepEqual(assessPinWalk(policy, floating), { complete: false, individualComplete: true,
        crossChannelVerified: false, issues: ["Floating inputs do not establish cross-channel isolation"] });
    const floatingStuck = structuredClone(floating);
    floatingStuck.observations[0].high.gpioA = 0;
    assert.equal(assessPinWalk(policy, floatingStuck).individualComplete, false);
    const driven = structuredClone(walk);
    driven.idle = "driven";
    for (const [index, observation] of driven.observations.entries()) {
        observation.low.driveMask = 0xffff;
        observation.low.driveValues = 0;
        observation.high.driveMask = 0xffff;
        observation.high.driveValues = 1 << index;
    }
    assert.deepEqual(assessPinWalk(policy, driven), { complete: true, issues: [] });
    const alternating = structuredClone(driven);
    for (const [index, observation] of alternating.observations.entries()) {
        for (const [snapshot, values] of [[observation.low, 0xaaaa & ~(1 << index)],
            [observation.high, 0xaaaa | (1 << index)]]) {
            snapshot.driveValues = values;
            snapshot.gpioA = 0;
            snapshot.gpioB = 0;
            for (let channel = 0; channel < 16; channel++) {
                const target = policy.pins[`D${channel}`].target;
                if (values & (1 << channel)) snapshot[`gpio${target[1]}`] |= 1 << Number(target.slice(2));
            }
        }
    }
    assert.deepEqual(assessPinWalk(policy, alternating), { complete: true, issues: [] });
    const drivenMismatch = structuredClone(driven);
    drivenMismatch.observations[0].high.gpioB = 0x80;
    assert.equal(assessPinWalk(policy, drivenMismatch).complete, false);
    const partialDrive = structuredClone(driven);
    partialDrive.observations[0].low.driveMask = 1;
    assert.equal(assessPinWalk(policy, partialDrive).complete, false);
    const changedBackground = structuredClone(driven);
    changedBackground.observations[0].high.driveValues = 3;
    assert.equal(assessPinWalk(policy, changedBackground).complete, false);
    assert.throws(() => assessPinWalk(policy, { ...walk, idle: "unknown" }), /metadata/);
});

test("physical internal timer fixture records disabled outputs and matching functional status", () => {
    const fixture = JSON.parse(readFileSync(new URL("../../evidence/stm32f103/internal-debug-series470-20261204.json", import.meta.url), "utf8"));
    assert.equal(fixture.source, "physical");
    for (const name of ["tim1", "tim3", "tim4"]) {
        const timer = fixture.additionalInternalTimers[name];
        assert.notEqual(timer.runningCnt[0], timer.runningCnt[1]);
        assert.equal(timer.runningStatus, 0x1f);
        assert.equal(timer.stoppedCnt[0], timer.stoppedCnt[1]);
        assert.equal(timer.clearedStatus, 0);
        assert.equal(timer.finalDier, 0);
        assert.equal(timer.finalCcer, 0);
    }
    assert.equal(fixture.additionalInternalTimers.tim1.initialBdtr, 0);
    assert.equal(fixture.additionalInternalTimers.tim1.finalBdtr, 0);
});

test("target metadata remains offline and board policies deny target operations", () => {
    const target = JSON.parse(readFileSync(new URL("../targets/stm32f103c8t6.json", import.meta.url), "utf8"));
    const policy = JSON.parse(readFileSync(new URL("../targets/blue-pill-rp2350a.json", import.meta.url), "utf8"));
    assert.equal(validateTargetDescriptor(target).silicon.architecture, "armv7-m");
    assert.equal(validateBoardPolicy(policy).targetId, target.id);
    const targetPins = [...Array.from({ length: 11 }, (_, index) => `PA${index}`), "PB6", "PB7", "PB8", "PB9", "PB0"];
    for (const [index, pin] of targetPins.entries()) assert.deepEqual(policy.pins[`D${index}`], { probe: index, target: pin });
    assert.deepEqual([policy.pins.swdio, policy.pins.swclk, policy.pins.tdi, policy.pins.tdo], [
        { probe: 16, target: "PA13" }, { probe: 17, target: "PA14" },
        { probe: 18, target: "PA15" }, { probe: 19, target: "PB3" }
    ]);
    assert.deepEqual(policy.pins.reset, { probe: 22, target: "NRST", electricalMode: "open-drain-only" });
    assert.deepEqual(policy.ground, { probe: "GND", target: "GND" });
    assert.deepEqual(policy.protectedResources, [20, 21, 23, 24, 25, 26, 27, 28, 29].map(pin => `probe.GP${pin}`));
    assert.deepEqual(policy.electrical, { logicVolts: 3.3, targetSupply: "probe-3v3", sharedPowerSupply: true,
        targetPoweredWhileProbeUsbPowered: true, voltageSenseAvailable: false, isolationAvailable: false,
        signalSeriesResistanceOhms: 470, seriesResistorSignalCount: Object.keys(policy.pins).length, powerAndGroundDirect: true,
        controlledPowerAvailable: false, independentPowerCycleAvailable: false, targetResetWired: true,
        targetResetControlImplemented: false });
    assert.throws(() => validateBoardPolicy({ ...policy, allowedOperations: ["read"] }), /unsafe/);
    assert.throws(() => validateBoardPolicy({ ...policy, electrical: { ...policy.electrical, isolationAvailable: true } }), /unsafe/);
    assert.throws(() => validateBoardPolicy({ ...policy, electrical: { ...policy.electrical, independentPowerCycleAvailable: true } }), /unsafe/);
    assert.throws(() => validateBoardPolicy({ ...policy, electrical: { ...policy.electrical, targetResetControlImplemented: true } }), /unsafe/);
    assert.throws(() => validateTargetDescriptor({ ...target, memory: [...target.memory, target.memory[0]] }), /memory/);
    assert.throws(() => validateTargetDescriptor({ ...target, memory: [{ ...target.memory[0], start: 0xffffffff }] }), /memory/);
    const copy = validateTargetDescriptor(target);
    copy.memory[0].size = 1;
    assert.equal(target.memory[0].size, 65536);
});

test("capture stream reports empty reads, ordered block identifiers and overruns", async () => {
    const channel = link();
    const probe = await CortexProbe.connect({ transport: channel.transport });
    const exchange = async (pending, command, payload, reply) => {
        await Promise.resolve();
        const packet = channel.requests.shift();
        assert.equal(packet.command, command);
        assert.deepEqual(packet.payload, payload);
        channel.send({ ...packet, flags: 1, payload: reply });
        return pending;
    };
    const empty = Buffer.alloc(0);
    await exchange(probe.captureStream.start({ hz: 10000, width: 2, mask: 1 }), 0x0620, Buffer.of(16, 39, 0, 0, 1, 0, 2), empty);
    assert.equal(await exchange(probe.captureStream.read(), 0x0622, empty, empty), null);
    const block = Buffer.alloc(516, 0x55);
    block.writeUInt32LE(7);
    assert.deepEqual(await exchange(probe.captureStream.read(), 0x0622, empty, block), { sequence: 7, packed: block.subarray(4) });
    const status = Buffer.alloc(18);
    status[0] = 3;
    status.writeUInt32LE(8, 10);
    status.writeUInt32LE(1, 14);
    assert.deepEqual(await exchange(probe.captureStream.status(), 0x0621, empty, status),
        { state: "overflow", width: 0, sampleHz: 0, blocksRead: 8, overruns: 1 });
    await exchange(probe.captureStream.cancel(), 0x0623, empty, empty);
    await probe.close();
});

test("half-bridge SDK preserves directional dead time and unresolved handoffs", async () => {
    const channel = link();
    const probe = await CortexProbe.connect({ transport: channel.transport });
    const legs = [{ high: 0, low: 1, highActiveHigh: false }];
    const output = { periodTicks: 24, legs: [{ phaseTicks: 3, highTicks: 8, lowToHighTicks: 2, highToLowTicks: 4 }] };
    const creating = probe.halfBridge.create({ legs, output });
    await Promise.resolve();
    const linkRequest = channel.requests.shift();
    assert.equal(linkRequest.command, 0x0659);
    assert.deepEqual([...linkRequest.payload], [0, 0, 0, 0, 1, 1, 24, 0, 0, 0, 0, 1, 2, 3, 0, 8, 0, 2, 0, 4, 0]);
    channel.send({ ...linkRequest, flags: 1, payload: Buffer.of(7, 0, 0, 0, 32, 0, 0, 0) });
    assert.deepEqual(await creating, { handle: 7, tickUs: 32 });
    const reading = probe.halfBridge.read(7);
    await Promise.resolve();
    const readRequest = channel.requests.shift();
    assert.equal(readRequest.command, 0x065a);
    const response = Buffer.alloc(39);
    response.set([2, 1, 1]);
    response.writeUInt32LE(55, 11);
    response.writeUInt16LE(3, 15);
    response.set([1, 1, 2, 0, 0, 0, 3], 17);
    response.writeUInt32LE(4, 35);
    channel.send({ ...readRequest, flags: 1, payload: response });
    assert.deepEqual(await reading, { state: "stopped", captureOverruns: 0, observedTicks: 0, lastChangeTick: 55, lastChangeMask: 3,
        legs: [{ observedLevels: { high: true, low: false }, overlaps: 2, lowToHighTicks: 3, highToLowTicks: null,
            unresolvedLowToHigh: 0, unresolvedHighToLow: 4 }] });
    await assert.rejects(probe.halfBridge.create({ legs, output: { ...output, periodTicks: 15 } }), RangeError);
    await probe.close();
});

test("DIR/PWM SDK encodes named ports and does not infer timing from static levels", async () => {
    const channel = link();
    const probe = await CortexProbe.connect({ transport: channel.transport });
    const exchange = async (pending, command, payload, response) => {
        await Promise.resolve();
        const packet = channel.requests.shift();
        assert.equal(packet.command, command);
        assert.deepEqual([...packet.payload], payload);
        channel.send({ ...packet, flags: 1, payload: response });
        return pending;
    };
    const config = { bindings: { pwm: 4, direction: 5 }, pwmActiveHigh: false,
        output: { periodTicks: 16, activeTicks: 16, direction: true } };
    assert.deepEqual(await exchange(probe.dirPwm.create(config), 0x0656,
        [0, 0, 0, 0, 4, 5, 2, 1, 16, 0, 0, 0, 16, 0, 0, 0, 1], Buffer.of(1, 0, 0, 0, 32, 0, 0, 0)),
    { handle: 1, tickUs: 32 });
    const status = Buffer.alloc(35);
    status.set([2, 1, 2]);
    status.writeUInt32LE(55, 7);
    const result = await exchange(probe.dirPwm.read(1), 0x0658, [1, 0, 0, 0], status);
    assert.deepEqual(result.observedLevels, { pwm: false, direction: true });
    assert.equal(result.observedTicks, 55);
    assert.equal(result.periodTicks, null);
    assert.equal(result.duty, null);
    await assert.rejects(probe.dirPwm.update(1, { ...config.output, activeTicks: 15 }), RangeError);
    await probe.close();
});

test("Master STEP/DIR preset binds fixture pins and replaces a route handle", async () => {
    const channel = link();
    const probe = await CortexProbe.connect({ transport: channel.transport });
    const exchange = async (command, payload, flags = 1) => {
        await new Promise(resolve => setImmediate(resolve));
        const packet = channel.requests.shift();
        assert.equal(packet.command, command);
        channel.send({ ...packet, flags, payload });
        return packet.payload;
    };
    const config = { bindings: { step: 1, direction: 2, a: 3, b: 4 }, initialAB: 2,
        setupTicks: 3, holdTicks: 2, responseTicks: 5, spacingTicks: 2 };
    const creating = probe.motion.create(config);
    const created = await exchange(0x0650, Buffer.of(1, 0, 0, 0, 32, 0, 0, 0));
    assert.deepEqual([...created], [0, 0, 0, 0, 1, 2, 3, 4, 2, 3, 0, 0, 0, 2, 0, 0, 0, 5, 0, 0, 0, 2, 0, 0, 0]);
    assert.deepEqual(await creating, { handle: 1, tickUs: 32 });
    const arming = probe.motion.arm(1, 1000);
    assert.deepEqual(await exchange(0x0651, Buffer.alloc(0)), Buffer.of(1, 0, 0, 0, 232, 3, 0, 0));
    await arming;
    const status = Buffer.alloc(29);
    status[0] = 1;
    status.writeUInt32LE(5, 1);
    status.writeInt32LE(-3, 5);
    const reading = probe.motion.read(1);
    assert.deepEqual(await exchange(0x0652, status), Buffer.of(1, 0, 0, 0));
    assert.equal((await reading).position, -3);
    const diagnostics = Buffer.concat([status, Buffer.of(1, 0, 0, 0, 2, 0, 0, 0)]);
    const diagnosticRead = probe.motion.read(1, { diagnostics: true });
    assert.deepEqual(await exchange(0x0652, diagnostics), Buffer.of(1, 0, 0, 0, 1));
    assert.equal((await diagnosticRead).queueOverruns, 2);
    const stopping = probe.motion.stop(1);
    assert.deepEqual(await exchange(0x0653, Buffer.alloc(0)), Buffer.of(1, 0, 0, 0));
    await stopping;
    const rebinding = probe.motion.rebind(1, { ...config, bindings: { ...config.bindings, a: 5, b: 6 } });
    assert.deepEqual((await exchange(0x0650, Buffer.of(2, 0, 0, 0, 32, 0, 0, 0))).subarray(0, 9),
        Buffer.of(1, 0, 0, 0, 1, 2, 5, 6, 2));
    assert.equal((await rebinding).handle, 2);
    const unlinking = probe.motion.unlink(2);
    assert.deepEqual(await exchange(0x0654, Buffer.alloc(0)), Buffer.of(2, 0, 0, 0));
    await unlinking;
    await probe.close();
});

test("Master macros stage chunks, bind named inputs and address a specific run", async () => {
    const channel = link();
    const probe = await CortexProbe.connect({ transport: channel.transport });
    const exchange = async (command, reply = Buffer.alloc(0)) => {
        await new Promise(resolve => setImmediate(resolve));
        const packet = channel.requests.shift();
        assert.equal(packet.command, command);
        channel.send({ ...packet, flags: 1, payload: reply });
        return packet.payload;
    };
    const slot = Buffer.alloc(72);
    slot.writeUInt32LE(0x20001000);
    slot.writeUInt16LE(1, 4);
    slot.writeUInt16LE(4096, 6);
    const inspect = probe.macros.inspect();
    assert.deepEqual(await exchange(0x0640, slot), Buffer.alloc(0));
    assert.deepEqual(await inspect, { loadAddress: 0x20001000, abi: 1, imageLimit: 4096, module: null });
    const pkg = Buffer.alloc(1022, 0xa5);
    const loading = probe.macros.load(pkg);
    assert.deepEqual(await exchange(0x0641), Buffer.concat([Buffer.alloc(4), pkg.subarray(0, 1020)]));
    assert.deepEqual(await exchange(0x0641), Buffer.of(252, 3, 0, 0, 0xa5, 0xa5));
    assert.deepEqual(await exchange(0x0642), Buffer.of(254, 3, 0, 0));
    await loading;
    const starting = probe.macros.start({ bindings: { input: 2 }, hz: 10000, samples: 4, parameter: 9 });
    const binding = await exchange(0x0643, Buffer.of(7, 0, 0, 0));
    assert.deepEqual(binding.subarray(0, 11), Buffer.of(16, 39, 0, 0, 4, 0, 9, 0, 0, 0, 2));
    assert.equal(binding.toString("ascii", 11, 16), "input");
    assert.equal(await starting, 7);
    const sending = probe.macros.send(7, 12);
    assert.deepEqual(await exchange(0x0645), Buffer.of(7, 0, 0, 0, 12, 0, 0, 0));
    await sending;
    const polling = probe.macros.poll(7);
    assert.deepEqual(await exchange(0x0644, Buffer.of(2, 4, 0, 0, 0, 4, 0, 0, 0)), Buffer.of(7, 0, 0, 0));
    assert.deepEqual(await polling, { state: "done", result: 4, samplesProcessed: 4 });
    await probe.close();
});

test("passive I/O sessions preserve raw samples and group edges on the PIO sample clock", async () => {
    const probe = new CortexProbe({ onData() {}, onDisconnect() {} });
    const calls = [];
    let samples = [0, 0x8000, 0x8000, 0x8100, 0x8000];
    let state = "done";
    probe.capture = {
        start: async config => { calls.push(config); },
        status: async () => ({ state, count: samples.length, sampleHz: 1000000, armedUs: 31n }),
        read: async (offset, count) => samples.slice(offset, offset + count),
        cancel: async () => { calls.push("cancel"); }
    };
    const stepDir = await probe.ioSession.capture({ version: 1, hz: 1000000, count: 5,
        signals: [{ name: "dir", pin: 15 }, { name: "step", pin: 8 }] });
    assert.deepEqual(stepDir.samples, samples);
    assert.deepEqual(stepDir.edges.map(edge => [edge.timeUs, edge.signals]), [
        [1, [{ name: "dir", high: true }]], [3, [{ name: "step", high: true }]],
        [4, [{ name: "step", high: false }]]
    ]);
    assert.deepEqual(calls, [{ hz: 1000000, count: 5, mask: 0x8100, width: 16, mode: 0, pin: 0 }, "cancel"]);

    calls.length = 0;
    samples = [1, 1, 2];
    const gpioConfig = { version: 1, hz: 1000000, count: 3,
        signals: [{ name: "gate", pin: 0 }, { name: "timer", pin: 1 }], trigger: { signal: "gate", edge: "rising" } };
    const gpio = await probe.ioSession.capture(gpioConfig);
    assert.deepEqual(gpio.edges, [{ index: 2, timeUs: 2, levels: 2, changed: 3,
        signals: [{ name: "gate", high: false }, { name: "timer", high: true }] }]);
    assert.deepEqual(calls, [{ hz: 1000000, count: 3, mask: 3, width: 2, mode: 1, pin: 0 }, "cancel"]);

    state = "overflow";
    const overflow = await probe.ioSession.capture(gpioConfig);
    assert.equal(overflow.state, "overflow");
    assert.deepEqual(overflow.samples, []);
    assert.deepEqual(overflow.edges, []);
    assert.equal(calls.at(-1), "cancel");
    await assert.rejects(probe.ioSession.capture({ ...gpioConfig, trigger: { signal: "unknown", edge: "rising" } }), RangeError);
    await assert.rejects(probe.ioSession.capture({ ...gpioConfig, outputs: [] }), RangeError);
    const abort = new AbortController();
    probe.capture.status = async () => { abort.abort(); return { state: "running" }; };
    await assert.rejects(probe.ioSession.capture({ ...gpioConfig, signal: abort.signal }), { name: "AbortError" });
    assert.equal(calls.at(-1), "cancel");
});

test("tick stimulus reports exact timing and rejects unrepresentable dwells before arming", async () => {
    const channel = link();
    const probe = await CortexProbe.connect({ transport: channel.transport });
    const queried = probe.stimulus.limits();
    await Promise.resolve();
    const query = channel.requests[0];
    assert.equal(query.command, 0x0614);
    const payload = Buffer.from([128, 209, 240, 8, 10, 0, 7, 0, 254, 0, 64, 31]);
    channel.send({ ...query, flags: 1, payload });
    const limits = await queried;
    assert.deepEqual(limits, { clockHz: 150000000, clockCyclesPerTick: 10, minDwellTicks: 7,
        maxEvents: 254, maxDurationUs: 8000 });
    const events = [{ value: 1, dwellTicks: 7 }, { value: 2, dwellTicks: 743 }];
    await assert.rejects(probe.stimulus.startTicks({ mask: 3, limits, events: [{ value: 1, dwellTicks: 6 }] }), RangeError);
    await assert.rejects(probe.stimulus.startCenter({ legs: [{ high: 0, low: 1 }], limits, periodTicks: Number.MAX_SAFE_INTEGER,
        frames: [[0]], deadTicks: 0 }), /duration/);
    assert.equal(channel.requests.length, 1);
    const started = probe.stimulus.startTicks({ mask: 3, limits, events });
    await Promise.resolve();
    const request = channel.requests[1];
    assert.equal(request.command, 0x0613);
    assert.deepEqual(request.payload, Buffer.from([3, 0, ...payload.subarray(0, 4), 1, 0, 7, 0, 2, 0, 231, 2]));
    channel.send({ ...request, flags: 1, payload: Buffer.from([17, 0, 0, 0]) });
    assert.equal(await started, 17);
});

test("low hold selects one pin and enforces a finite duration", async () => {
    const channel = link();
    const probe = await CortexProbe.connect({ transport: channel.transport });
    for (const [pin, ms] of [[16, 5000], [-1, 100], [1, 9], [1, 6001], [1, 10.1]]) {
        await assert.rejects(probe.stimulus.holdLow(pin, ms), RangeError);
    }
    assert.equal(channel.requests.length, 0);
    const started = probe.stimulus.holdLow(5, 5500);
    await Promise.resolve();
    const request = channel.requests[0];
    assert.equal(request.command, 0x0615);
    assert.deepEqual(request.payload, Buffer.from([32, 0, 0x7c, 0x15]));
    channel.send({ ...request, flags: 1, payload: Buffer.from([1, 0, 0, 0]) });
    assert.equal(await started, 1);
});

test("bounded stimulus uses timed events, job IDs and independent completion notifications", async () => {
    const channel = link();
    const probe = await CortexProbe.connect({ transport: channel.transport });
    await assert.rejects(probe.stimulus.start({ mask: 3, repeat: 3, events: [{ value: 1, dwellUs: 2000 },
        { value: 2, dwellUs: 1500 }] }), RangeError);
    assert.equal(channel.requests.length, 0);

    const started = probe.stimulus.start({ mask: 3, repeat: 2, events: [{ value: 1, dwellUs: 40 },
        { value: 2, dwellUs: 120 }] });
    await Promise.resolve();
    const start = channel.requests[0];
    assert.equal(start.command, 0x0610);
    assert.deepEqual(start.payload, Buffer.from([3, 0, 2, 0, 1, 0, 40, 0, 2, 0, 120, 0]));
    channel.send({ ...start, flags: 1, payload: Buffer.from([17, 0, 0, 0]) });
    assert.equal(await started, 17);

    const completed = once(probe, "stimulusComplete");
    const canceled = probe.stimulus.cancel(17);
    await Promise.resolve();
    const cancel = channel.requests[1];
    assert.equal(cancel.command, 0x0612);
    assert.deepEqual(cancel.payload, Buffer.from([17, 0, 0, 0]));
    channel.send({ ...cancel, flags: 1, payload: Buffer.from([0, 0, 4, 0]) });
    assert.deepEqual(await canceled, { running: false, result: 4 });

    const event = Buffer.alloc(15);
    event[0] = 4;
    event.writeBigUInt64LE(1234n, 1);
    event.writeUInt32LE(17, 9);
    event.writeUInt16LE(4, 13);
    channel.send({ version: 1, flags: 4, command: 0x00f0, id: 0, payload: event });
    assert.deepEqual(await completed, [{ id: 17, result: 4, timestampUs: 1234n }]);
    await probe.close();
});

test("connected profile only executes the GPIO register diagnostic", async () => {
    const channel = link();
    const probe = await CortexProbe.connect({ transport: channel.transport });
    const pending = probe.diagnostics.selfTest();
    await Promise.resolve();
    assert.equal(channel.requests[0].command, 1);
    channel.send({ ...channel.requests[0], flags: 1,
        payload: Buffer.from(JSON.stringify({ profile: "blackpill-bluepill-profile-a" })) });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(channel.requests[1].command, 7);
    assert.deepEqual(channel.requests[1].payload, Buffer.of(0));
    channel.send({ ...channel.requests[1], flags: 1, payload: Buffer.from([0, 26, 0, 0, 0]) });
    const result = await pending;
    assert.equal(result.results.length, 69);
    assert.equal(result.results[0].status, "pass");
    assert.ok(result.results.slice(1).every(entry => entry.status === "protected" && entry.reason === "connected-target profile"));
    assert.equal(channel.requests.length, 2);
    await probe.close();
});

test("unknown profile never triggers internal diagnostics", async () => {
    const channel = link();
    const probe = await CortexProbe.connect({ transport: channel.transport });
    const pending = probe.diagnostics.selfTest();
    await Promise.resolve();
    channel.send({ ...channel.requests[0], flags: 1, payload: Buffer.from('{"profile":"future-profile"}') });
    await assert.rejects(pending, /Unknown probe profile/);
    assert.equal(channel.requests.length, 1);
    await probe.close();
});

test("VCD uses configured sample timing and emits only selected channel changes", () => {
    const vcd = captureVcd([0, 4, 5, 1, 0], { clockHz: 150000000, divisor256: 1000, mask: 1 });
    assert.match(vcd, /\$timescale 1ps \$end/);
    assert.match(vcd, /\$var wire 1 ! D0 \$end/);
    assert.doesNotMatch(vcd, /D2|#52083\n|#156250\n/);
    assert.match(vcd, /#0\n\$dumpvars\n0!\n\$end\n#104167\n1!\n#208333\n0!\n$/);
    assert.throws(() => captureVcd([], { clockHz: 150000000, divisor256: 1000 }), RangeError);
});

test("CRC vector, fragmented maximum payload, corruption and oversized frame recovery", () => {
    assert.equal(crc32(Buffer.from("123456789")), 0xcbf43926);
    const payload = Buffer.alloc(1024, 0x7f);
    payload[0] = 0;
    payload[770] = 0;
    const packet = { version: 1, flags: 0, command: 0x0102, id: 0x12345678, payload };
    const frame = encode(packet);
    const corrupt = Buffer.from(frame);
    corrupt[2] ^= 0x80;
    /** @type {Packet[]} */
    const packets = [];
    let bad = 0;
    const decoder = new Decoder();
    for (const byte of Buffer.concat([corrupt, Buffer.alloc(4096, 1), Buffer.from([0]), frame])) {
        decoder.feed(Uint8Array.of(byte), decoded => packets.push(decoded), () => bad++);
    }
    assert.equal(bad, 2);
    assert.deepEqual(packets, [packet]);
    assert.throws(() => encode({ ...packet, payload: Buffer.alloc(1025) }), RangeError);
});

test("negotiates, correlates overlapping responses, and separates async events", async () => {
    const channel = link();
    const probe = await CortexProbe.connect({ transport: channel.transport });
    const first = probe.system.echo(Buffer.alloc(1024, 7));
    let responses = 0;
    probe.on("response", () => ++responses);
    const second = probe.system.echo(Buffer.from([0, 255]));
    await Promise.resolve();
    const [requestOne, requestTwo] = channel.requests;
    assert.notEqual(requestOne.id, requestTwo.id);
    const event = once(probe, "event");
    channel.send({ version: 1, flags: 4, command: 0x00f0, id: 0, payload: Buffer.from([2, 1, 0, 0, 0, 1, 0, 0, 0]) });
    channel.send({ ...requestTwo, flags: 1, command: requestTwo.command + 1 });
    channel.send({ ...requestTwo, flags: 3, payload: Buffer.alloc(1) });
    assert.equal(responses, 0);
    channel.send({ ...requestTwo, flags: 1 });
    channel.send({ ...requestTwo, flags: 1 });
    channel.send({ ...requestOne, flags: 1 });
    assert.equal(responses, 2);
    assert.deepEqual(await event, [{ kind: 2, timestampUs: 0x100000001n }]);
    assert.deepEqual(await first, requestOne.payload);
    assert.deepEqual(await second, requestTwo.payload);
    await probe.close();
});

test("rejects unsafe SDK options, propagates structured errors, and cancels waits", async () => {
    const channel = link();
    const probe = await CortexProbe.connect({ transport: channel.transport });
    await assert.rejects(probe.gpio.configure({ pin: "D0", mode: "output" }), /passive/);
    await assert.rejects(probe.tunnel.configure({ protocol: "uart" }), /software loopback/);
    await assert.rejects(probe.safety.observe(0), RangeError);
    const rejected = assert.rejects(probe.safety.observe(), error => error instanceof ProbeError && error.status === 4);
    await Promise.resolve();
    channel.send({ ...channel.requests[0], flags: 3, payload: Buffer.from([4, 0]) });
    await rejected;
    const controller = new AbortController();
    const aborted = assert.rejects(probe.request(5, Buffer.alloc(0), { signal: controller.signal }), /aborted/);
    controller.abort();
    await aborted;
    assert.equal(channel.requests.length, 1);
    await assert.rejects(probe.request(5, Buffer.alloc(0), { timeoutMs: 5 }), /timed out/);
    const unplugged = assert.rejects(probe.request(1), /unplugged/);
    channel.disconnect();
    await unplugged;
    await assert.rejects(probe.request(1), /closed/);
    await probe.close();
});

test("replay is offline, preserves provenance and does not invent observations", async () => {
    /** @type {import('../src/replay.js').Fixture} */
    const fixture = { schemaVersion: 1, source: "synthetic", target: { id: "unit-test" },
        scenarioId: "counter", stimulus: { steps: 2 }, observations: [{ id: "counter", value: 2 }] };
    const replay = new ReplayBackend(fixture);
    const result = await replay.run({ id: "counter" });
    assert.deepEqual(result, fixture);
    result.observations[0].value = 9;
    assert.deepEqual(await replay.run({ id: "counter" }), fixture);
    await assert.rejects(replay.run({ id: "unknown" }), /no matching/);
    assert.throws(() => new ReplayBackend({ ...fixture, source: "physical" }), /SHA-256/);
});

test("internal timing rejects unsafe offsets and preserves 64-bit measured timestamps", async () => {
    const channel = link();
    const probe = await CortexProbe.connect({ transport: channel.transport });
    await assert.rejects(probe.timing.start([10, 4]), RangeError);
    const submitted = probe.timing.start([0, 100]);
    await Promise.resolve();
    assert.equal(channel.requests[0].command, 0x0500);
    assert.equal(channel.requests[0].payload.readUInt32LE(4), 100);
    channel.send({ ...channel.requests[0], flags: 1, payload: Buffer.alloc(0) });
    await submitted;
    const sampled = probe.timing.read();
    await Promise.resolve();
    const payload = Buffer.alloc(18);
    payload[0] = 2;
    payload[1] = 1;
    payload.writeBigUInt64LE(0x100000000n, 2);
    payload.writeBigUInt64LE(0x100000003n, 10);
    channel.send({ ...channel.requests[1], flags: 1, payload });
    assert.deepEqual(await sampled, { count: 2, complete: 1,
        samples: [{ scheduledUs: 0x100000000n, servicedUs: 0x100000003n, latenessUs: 3n }] });
    await probe.close();
});

test("BOOTSEL requires explicit confirmation and waits for an empty acknowledgement", async () => {
    const channel = link();
    const probe = await CortexProbe.connect({ transport: channel.transport });
    await assert.rejects(Reflect.apply(probe.system.enterBootsel, undefined, [{}]), /confirmation/);
    assert.equal(channel.requests.length, 0);
    const handoff = probe.system.enterBootsel({ confirm: true });
    await Promise.resolve();
    const request = channel.requests[0];
    assert.equal(request.command, 0x0a00);
    assert.equal(request.payload.toString("ascii"), "BOOTSEL");
    channel.send({ ...request, flags: 1, payload: Buffer.alloc(0) });
    await handoff;
    await probe.close();
});
test("SWD accepts stable non-STM32 debug and memory access ports", async () => {
    let id = 0x0bb11477;
    const probe = {
        system: { info: async () => ({profile:"blackpill-connected"}), capabilities: async () => ({swd:true}) },
        safety: {keepalive:async()=>{},release:async()=>{}},
        request: async (command,payload) => {
            if (command === 0x0401) return Buffer.alloc(5);
            if (command !== 0x0402) return Buffer.alloc(0);
            const reply=Buffer.alloc(5);
            if (!payload[0] && payload[1]) {
                const value=payload[2]===0 ? id : payload[2]===4 ? 0xa0000000 : 0x04770021;
                reply.writeUInt32LE(value,1);
            }
            return reply;
        }
    };
    const memory=new SwdMemory(probe);
    await memory.open();
    assert.equal(memory.debugPortId,0x0bb11477);
    assert.equal(memory.accessPortId,0x04770021);
    await memory.recover();
    id=0x1ba01477;
    await assert.rejects(memory.recover(),/changed during recovery/);
    await memory.close();
});
