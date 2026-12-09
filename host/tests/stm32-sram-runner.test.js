// @ts-check
"use strict";

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { createCampaignProgress } from "../src/campaign-progress.js";
import { runSramAgent, runSramAgentResident, STM32F103C8_LAYOUT as layout } from "../src/stm32-sram-runner.js";

const residentMagic = 0x52534d31;

const serial = "0123456789abcdef";
const uid = "00112233445566778899aabb";
const addresses = Object.freeze({ loadAddress: 0x20000400, entryAddress: 0x20000409, vectorAddress: 0x20000400,
    returnTrapAddress: 0x20000411, bssStart: 0x20000600, bssLength: 0x100,
    stackBottom: 0x20004000, stackPointer: 0x20005000, resultAddress: 0x20003e00, resultLength: 0x200,
    completionAddress: 0x20003e00, completionValue: 0x5352414d });

function digest(data) { return createHash("sha256").update(data).digest("hex"); }

function checksumWord(checksum, value) {
    for (let shift = 0; shift < 32; shift += 8) checksum = Math.imul(checksum ^ ((value >>> shift) & 0xff), 16777619) >>> 0;
    return checksum;
}

function residentRequestChecksum(mailbox) {
    let checksum = 2166136261;
    for (const offset of [4, 8, 12, 24, 28, 32, 36]) checksum = checksumWord(checksum, mailbox.readUInt32LE(offset));
    for (let offset = 48; offset < 112; offset += 4) checksum = checksumWord(checksum, mailbox.readUInt32LE(offset));
    return checksum;
}

function residentResultChecksum(mailbox) {
    let checksum = 2166136261;
    for (let offset = 4; offset < 48; offset += 4) checksum = checksumWord(checksum, mailbox.readUInt32LE(offset));
    for (let offset = 48; offset < 496; offset += 4) checksum = checksumWord(checksum, mailbox.readUInt32LE(offset));
    return checksumWord(checksum, mailbox.readUInt32LE(500));
}

function createFixture({ hang = false, failRestore = false, mutateFlash = false, returnOnRun = false,
    residentMode = false, residentHang = false, corruptResidentResult = false } = {}) {
    const observerImage = Buffer.from([0x46, 0x31, 0x30, 0x33, 0x4f, 0x42, 0x53, 0x31]);
    const image = Buffer.alloc(512, 0x00);
    image.writeUInt32LE(addresses.stackPointer, 0);
    image.writeUInt32LE(addresses.entryAddress, 4);
    image.writeUInt16LE(0xbe00, addresses.returnTrapAddress - layout.agentBase - 1);
    const sram = Buffer.alloc(layout.sramSize);
    for (let index = 0; index < sram.length; index++) sram[index] = index % 251;
    sram.writeUInt32LE(0x4350504f, 0);
    sram.writeUInt32LE(1, 4);
    sram.fill(0, 0x100, 0x100 + 216);
    sram.writeUInt32LE(0x43505254, 0x100);
    sram.writeUInt32LE(1, 0x104);
    sram.writeUInt32LE(4, 0x108);
    sram.writeUInt32LE(48, 0x10c);
    sram.fill(0x5a, addresses.bssStart - layout.sramBase, addresses.bssStart - layout.sramBase + addresses.bssLength);
    const flash = Buffer.alloc(layout.flashSize, 0xff);
    observerImage.copy(flash);
    const registers = Array.from({ length: 23 }, (_, index) => (0x1000 + index) >>> 0);
    registers[13] = addresses.stackPointer - 16;
    registers[15] = 0x08000101;
    registers[16] = 0x01000000;
    const values = new Map([
        [layout.deviceIdAddress, layout.expectedDeviceId], [layout.rccCrAddress, 2], [layout.rccCfgrAddress, 0],
        [layout.vtor, 0x08000000], [layout.dhcsr, 0x00010000]
    ]);
    const debug = { dcrdr: 0, dcrsr: 0, halted: false, started: false, resetCount: 0, openOptions: null,
        closeCount: 0, bssZeroAtStart: false, lastResidentSequence: 0, residentSequences: [], residentModes: [],
        residentIdleWrites: 0, residentRestoreCount: 0, agentUploadWords: 0, executionActive: false };
    function completeResidentRequest() {
        if (residentHang) return;
        const mailboxOffset = addresses.resultAddress - layout.sramBase;
        const mailbox = sram.subarray(mailboxOffset, mailboxOffset + 512);
        const sequence = mailbox.readUInt32LE(12);
        assert.equal(mailbox.readUInt32LE(496), residentMagic);
        assert.equal(mailbox.readUInt32LE(500), residentRequestChecksum(mailbox));
        assert.equal(sequence, mailbox.readUInt32LE(508) + 1);
        debug.executionActive = true;
        debug.residentSequences.push(sequence);
        debug.residentModes.push(mailbox.readUInt32LE(24));
        mailbox.writeUInt32LE(2, 16);
        mailbox.writeUInt32LE(0, 20);
        mailbox.writeUInt32LE(8000000, 40);
        for (let index = 0; index < mailbox.readUInt32LE(36); index++) {
            const resultOffset = 112 + index * 48;
            mailbox.writeUInt32LE(mailbox.readUInt32LE(28), resultOffset);
            mailbox.writeUInt32LE(mailbox.readUInt32LE(48 + index * 8), resultOffset + 4);
            mailbox.writeUInt32LE(mailbox.readUInt32LE(52 + index * 8), resultOffset + 8);
            mailbox.writeUInt32LE(0, resultOffset + 12);
        }
        mailbox.writeUInt32LE(sequence, 508);
        mailbox.writeUInt32LE((residentResultChecksum(mailbox) ^ (corruptResidentResult ? 1 : 0)) >>> 0, 504);
        mailbox.writeUInt32LE(addresses.completionValue, 0);
        debug.lastResidentSequence = sequence;
        debug.executionActive = false;
    }
    const memory = {
        probe: {
            system: {
                info: async () => ({ profile: "blackpill-bluepill-profile-a" }),
                capabilities: async () => ({ swd: true })
            }
        },
        open: async options => { debug.openOptions = options; },
        close: async () => { debug.closeCount++; },
        async readMemory(address, length) {
            if (address >= layout.sramBase && address + length <= layout.sramBase + sram.length) {
                return Buffer.from(sram.subarray(address - layout.sramBase, address - layout.sramBase + length));
            }
            if (address >= layout.flashBase && address + length <= layout.flashBase + flash.length) {
                return Buffer.from(flash.subarray(address - layout.flashBase, address - layout.flashBase + length));
            }
            if (address === layout.uidAddress && length === 12) return Buffer.from(uid, "hex");
            if (length === 4) return wordBuffer(await this.read32(address));
            throw new Error(`Unexpected read 0x${address.toString(16)}+${length}`);
        },
        async read32(address) {
            if (address === layout.dhcsr) return 0x00010000 | (debug.halted ? 0x00020000 : 0);
            if (address === layout.dcrdr) return debug.dcrdr;
            if (address === layout.dcrsr) return debug.dcrsr;
            if (address === layout.observerMailbox + 8) return sram.readUInt32LE(8);
            if (address === layout.observerMailbox + 12) return sram.readUInt32LE(12);
            if (address >= layout.sramBase && address + 4 <= layout.sramBase + sram.length) return sram.readUInt32LE(address - layout.sramBase);
            return values.get(address) ?? 0;
        },
        async write32(address, value) {
            if (address === layout.dcrdr) { debug.dcrdr = value >>> 0; return; }
            if (address === layout.dcrsr) {
                const index = value & 0x1f;
                debug.dcrsr = value >>> 0;
                assert.ok(index <= 18 || index === 20, "unexpected Cortex-M3 DCRSR selector");
                if (value & 0x10000) registers[index] = debug.dcrdr;
                else debug.dcrdr = registers[index] ?? 0;
                return;
            }
            if (address === layout.dhcsr) {
                if (value === 0xa05f0003) debug.halted = true;
                if (value === 0xa05f0001) {
                    debug.halted = false;
                    if (!debug.started) {
                        debug.started = true;
                        debug.bssZeroAtStart = sram.subarray(addresses.bssStart - layout.sramBase,
                            addresses.bssStart - layout.sramBase + addresses.bssLength).every(value => value === 0);
                        debug.returnTrapAtStart = registers[14];
                        if (failRestore) sram.writeUInt32LE(0xaaaaaaaa, 0);
                        if (mutateFlash) flash[0] ^= 0xff;
                        if (residentMode && sram.readUInt32LE(addresses.resultAddress - layout.sramBase + 496) === residentMagic) {
                            completeResidentRequest();
                        } else if (!hang && !returnOnRun) {
                            sram.writeUInt32LE(addresses.completionValue, addresses.completionAddress - layout.sramBase);
                            sram.writeUInt32LE(0xdeadbeef, 0x1000);
                        }
                        if (returnOnRun) debug.halted = true;
                    }
                }
                return;
            }
            if (address === layout.aircr) {
                debug.resetCount++;
                debug.halted = false;
                sram.writeUInt32LE(0x4350504f, 0);
                sram.writeUInt32LE(1, 4);
                return;
            }
            if (address >= layout.sramBase && address + 4 <= layout.sramBase + sram.length) {
                const offset = address - layout.sramBase;
                if (failRestore && debug.started && address === layout.sramBase) throw new Error("Injected SRAM restore failure");
                sram.writeUInt32LE(value >>> 0, offset);
                if (address === layout.observerMailbox + 8) sram.writeUInt32LE(value >>> 0, offset + 4);
                if (residentMode && debug.started && !debug.halted && address >= addresses.resultAddress &&
                    address < addresses.resultAddress + 512 && !debug.executionActive) debug.residentIdleWrites++;
                if (!debug.started && address >= addresses.loadAddress && address < addresses.loadAddress + image.length) {
                    debug.agentUploadWords++;
                }
                if (residentMode && debug.started && !debug.halted && address === addresses.resultAddress + 12 &&
                    value !== debug.lastResidentSequence) completeResidentRequest();
                if (residentMode && debug.started && address === addresses.resultAddress + 496 && value === 0) {
                    debug.halted = true;
                }
                if (debug.started && address === layout.sramBase) debug.residentRestoreCount++;
                return;
            }
            values.set(address, value >>> 0);
        }
    };
    return { memory, image, observerImage, sram, debug, beforeAgentWorkspace: Buffer.from(sram.subarray(0x400, 0x5000)) };
}

function wordBuffer(value) {
    const data = Buffer.alloc(4);
    data.writeUInt32LE(value >>> 0);
    return data;
}

function optionsFor(fixture, extra = {}) {
    return { serial, image: fixture.image, expectedAgentSha256: digest(fixture.image), observerImage: fixture.observerImage,
        observerSha256: digest(fixture.observerImage), expectedUid: uid, addresses, memory: fixture.memory,
        timeoutMs: 40, pollIntervalMs: 1, ...extra };
}

test("runs a pinned SRAM image, verifies its result, and restores observer SRAM/core state", async () => {
    const fixture = createFixture();
    const result = await runSramAgent(optionsFor(fixture));
    assert.equal(result.agentSha256, digest(fixture.image));
    assert.equal(result.cleanup, "full-sram-and-core-restored-flash-observer-acknowledged");
    assert.equal(result.result.readUInt32LE(0), addresses.completionValue);
    assert.ok(result.result.subarray(4).every(value => value === 0));
    assert.equal(fixture.debug.openOptions.halfPeriodUs, 2);
    assert.equal(fixture.debug.closeCount, 1);
    assert.equal(fixture.debug.resetCount, 0);
    assert.equal(fixture.debug.bssZeroAtStart, true);
    assert.equal(digest(fixture.sram.subarray(0x400, 0x5000)), digest(fixture.beforeAgentWorkspace));
});

test("passes an opt-in PIO clock through the SRAM runner", async () => {
    const fixture = createFixture();
    const result = await runSramAgent(optionsFor(fixture, { swdClockHz: 500000 }));
    assert.deepEqual(fixture.debug.openOptions, { clockHz: 500000 });
    assert.deepEqual(result.swd, { clockHz: 500000 });
    await assert.rejects(runSramAgent(optionsFor(createFixture(), { swdClockHz: 999 })), /PIO SWD clock/);
    await assert.rejects(runSramAgent(optionsFor(createFixture(), { swdClockHz: 500000, halfPeriodUs: 1 })), /either SWD/);
});

test("hands off a running hardware fixture, restores SRAM and resets to the locked pinned observer", async () => {
    const fixture = createFixture();
    const read32 = fixture.memory.read32;
    fixture.memory.read32 = async address => address === 0x40022010 ? 0x80 : read32(address);
    const result = await runSramAgent(optionsFor(fixture, { resetObserverAfterAgent: true,
        afterAgentStart: async memory => {
            assert.equal(memory, fixture.memory);
            assert.equal(fixture.debug.started, true);
            assert.equal(fixture.debug.resetCount, 0);
        } }));
    assert.equal(result.cleanup, "full-sram-restored-and-locked-pinned-flash-observer-acknowledged");
    assert.equal(result.result.readUInt32LE(0), addresses.completionValue);
    assert.equal(fixture.debug.resetCount, 1);
    assert.equal(fixture.debug.closeCount, 1);
    assert.ok(fixture.sram.subarray(0x400, 0x5000).equals(fixture.beforeAgentWorkspace));
});

test("explicit discard mode verifies before reset without restoring SRAM", async () => {
    const fixture = createFixture();
    const read32 = fixture.memory.read32;
    const readMemory = fixture.memory.readMemory;
    let fullSramReads = 0;
    fixture.memory.read32 = async address => address === 0x40022010 ? 0x80 : read32(address);
    fixture.memory.readMemory = async (address, length) => {
        if (address === layout.sramBase && length === layout.sramSize) fullSramReads++;
        return readMemory.call(fixture.memory, address, length);
    };
    let verified = false;
    const result = await runSramAgent(optionsFor(fixture, { resetObserverAfterAgent: true, discardSramOnReset: true,
        beforeObserverResume: async () => { assert.equal(fixture.debug.halted, true); verified = true; } }));
    assert.equal(verified, true);
    assert.equal(result.cleanup, "sram-discarded-locked-pinned-flash-observer-reset-and-acknowledged");
    assert.equal(fixture.debug.resetCount, 1);
    assert.equal(fixture.debug.residentRestoreCount, 0);
    assert.equal(fullSramReads, 0);
    assert.notDeepEqual(fixture.sram.subarray(0x400, 0x5000), fixture.beforeAgentWorkspace);
    await assert.rejects(runSramAgent(optionsFor(createFixture(), { discardSramOnReset: true })), /pre-resume verification/);
});

test("discard mode does not reset when pre-resume verification fails", async () => {
    const fixture = createFixture();
    await assert.rejects(runSramAgent(optionsFor(fixture, { resetObserverAfterAgent: true, discardSramOnReset: true,
        beforeObserverResume: async () => { throw new Error("verification failed"); } })), /recovery failed/);
    assert.equal(fixture.debug.resetCount, 0);
});

test("runs resident A-B-A batches with one upload, verified sequence handshakes, and one restoration", async () => {
    const fixture = createFixture({ residentMode: true });
    const dmaCases = [[1, 1], [2, 2], [4, 1], [31, 2], [64, 1], [127, 2], [255, 1], [256, 2]];
    const timerCases = [[8, 1], [9, 2], [64, 2], [255, 2], [1024, 1], [2048, 1], [4096, 1], [8192, 1]];
    const result = await runSramAgentResident(optionsFor(fixture, { jobs: [
        { mode: 1, seed: 0x6d2b79f5, cases: dmaCases.map(([itemCount, repetitions]) => ({ itemCount, repetitions })) },
        { mode: 2, cases: timerCases.map(([itemCount, repetitions]) => ({ itemCount, repetitions })) },
        { mode: 1, seed: 0x6d2b79f5, cases: dmaCases.map(([itemCount, repetitions]) => ({ itemCount, repetitions })) }
    ] }));
    assert.deepEqual(fixture.debug.residentSequences, [1, 2, 3]);
    assert.deepEqual(fixture.debug.residentModes, [1, 2, 1]);
    assert.ok(fixture.debug.residentIdleWrites > 0);
    assert.equal(fixture.debug.agentUploadWords, (fixture.image.length + 3) >>> 2);
    assert.equal(fixture.debug.residentRestoreCount, 1);
    assert.equal(fixture.debug.closeCount, 1);
    assert.equal(result.resident.jobCount, 3);
    assert.equal(result.resident.jobs.reduce((count, job) => count + job.caseCount, 0), 24);
    assert.equal(result.resident.payloadBytes, 3 * 1024);
    assert.ok(result.resident.jobs.every(job => job.requestChecksum > 0 && job.resultChecksum > 0));
    assert.ok(Number.isFinite(result.upload.writeBytesPerSecond));
    assert.ok(Number.isFinite(result.resident.payloadBytesPerSecond));
    assert.equal(result.cleanup, "full-sram-and-core-restored-flash-observer-acknowledged");
});

test("restores once after a resident result checksum mismatch", async () => {
    const fixture = createFixture({ residentMode: true, corruptResidentResult: true });
    await assert.rejects(runSramAgentResident(optionsFor(fixture, { jobs: [
        { mode: 1, seed: 9, cases: [{ itemCount: 1, repetitions: 1 }] }
    ] })), /Resident result checksum mismatch/);
    assert.equal(fixture.debug.residentRestoreCount, 1);
    assert.equal(fixture.debug.closeCount, 1);
});

test("bounds resident jobs and restores after a resident job deadline", async t => {
    const tooMany = createFixture({ residentMode: true });
    await assert.rejects(runSramAgentResident(optionsFor(tooMany, { jobs: Array.from({ length: 25 }, () => ({
        mode: 1, seed: 9, cases: [{ itemCount: 1, repetitions: 1 }]
    })) })), /1-24 requests/);
    assert.equal(tooMany.debug.started, false);

    await t.test("timeout", async () => {
        const fixture = createFixture({ residentMode: true, residentHang: true });
        await assert.rejects(runSramAgentResident(optionsFor(fixture, { jobTimeoutMs: 10, sessionTimeoutMs: 100,
            jobs: [{ mode: 1, seed: 9, cases: [{ itemCount: 1, repetitions: 1 }] }] })), /resident job timeout/);
        assert.equal(fixture.debug.residentRestoreCount, 1);
        assert.equal(fixture.debug.closeCount, 1);
    });
});

test("times out a nonreturning agent and restores the observer without retrying execution", async () => {
    const fixture = createFixture({ hang: true });
    const lines = [];
    let advance = 0;
    const progress = createCampaignProgress({ now: () => performance.now() + advance,
        write: line => { lines.push(line); return true; } });
    progress.plan(2);
    progress.begin("seed 42");
    progress.complete("PASS");
    progress.begin("seed 7");
    try {
        await assert.rejects(runSramAgent(optionsFor(fixture, { timeoutMs: 10, progress, afterAgentStart: async () => {
            advance = 16000;
            progress.heartbeat();
        } })), /execution timeout/);
    } finally { progress.close(); }
    const output = lines.join("");
    assert.match(output, /Trial 2\/2 seed 7 \| running fixture \| no confirmed device response yet \| deadline in 0 s\n/);
    assert.match(output, /execution timeout \| last completed trial 1\/2 \(seed 42\)\n.*restoring target.*\n.*restoration complete:/);
    assert.equal(digest(fixture.sram.subarray(0x400, 0x5000)), digest(fixture.beforeAgentWorkspace));
    assert.equal(fixture.debug.resetCount, 0);
    assert.equal(fixture.debug.closeCount, 1);
});

test("falls back to the pinned flash observer when SRAM restoration fails", async () => {
    const fixture = createFixture({ failRestore: true });
    await assert.rejects(runSramAgent(optionsFor(fixture)), /pinned flash observer reset and verified/);
    assert.equal(fixture.debug.resetCount, 1);
});

test("does not report observer recovery if the agent changed flash", async () => {
    const fixture = createFixture({ mutateFlash: true });
    await assert.rejects(runSramAgent(optionsFor(fixture)), /pinned flash observer recovery failed/);
    assert.equal(fixture.debug.resetCount, 1);
});

test("failed flash verification prevents both observer resume and reset", async () => {
    const fixture = createFixture({ mutateFlash: true });
    let checks = 0;
    await assert.rejects(runSramAgent({ ...optionsFor(fixture), beforeObserverResume: async () => {
        assert.equal(fixture.debug.halted, true);
        checks++;
        throw new Error("Independent flash verification failed");
    } }), /pinned flash observer recovery failed/);
    assert.equal(checks, 2);
    assert.equal(fixture.debug.resetCount, 0);
    assert.equal(fixture.debug.halted, true);
});

test("routes an unexpected agent return to the in-image BKPT trap", async () => {
    const fixture = createFixture({ returnOnRun: true });
    await assert.rejects(runSramAgent(optionsFor(fixture)), /without publishing its completion marker/);
    assert.equal(fixture.debug.returnTrapAtStart, addresses.returnTrapAddress);
});

test("connects only through the explicitly selected probe serial", async () => {
    const fixture = createFixture();
    let selectedSerial = "";
    await assert.rejects(runSramAgent(optionsFor(fixture, { memory: undefined, connect: async options => {
        selectedSerial = options.serial;
        throw new Error("offline connector stub");
    } })), /offline connector stub/);
    assert.equal(selectedSerial, serial);
});

test("rejects unsafe addresses, mismatched image digests, clocks, and target identity before execution", async t => {
    const badAddresses = { ...addresses, vectorAddress: addresses.vectorAddress + 4 };
    const cases = [
        ["vector layout", { addresses: badAddresses }, /Vector table/],
        ["missing address", { addresses: { ...addresses, vectorAddress: undefined } }, /vectorAddress must be/],
        ["agent digest", { expectedAgentSha256: "0".repeat(64) }, /Agent image SHA-256/],
        ["clock source", { memory: createFixtureClockMismatch().memory }, /clock must use/],
        ["target identity", { memory: createFixtureDeviceMismatch().memory }, /debug ID/]
    ];
    for (const [name, overrides, pattern] of cases) {
        await t.test(name, async () => {
            const fixture = createFixture();
            const opts = optionsFor(fixture, overrides);
            await assert.rejects(runSramAgent(opts), pattern);
            assert.equal(fixture.debug.started, false);
        });
    }
});

function createFixtureClockMismatch() {
    const fixture = createFixture();
    const original = fixture.memory.read32;
    fixture.memory.read32 = async address => address === layout.rccCfgrAddress ? 0x8 : original.call(fixture.memory, address);
    return fixture;
}

function createFixtureDeviceMismatch() {
    const fixture = createFixture();
    const original = fixture.memory.read32;
    fixture.memory.read32 = async address => address === layout.deviceIdAddress ? 0x20036411 : original.call(fixture.memory, address);
    return fixture;
}