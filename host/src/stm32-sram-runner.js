// @ts-check
"use strict";

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { CortexProbe } from "./index.js";
import { SwdMemory } from "./swd.js";

export const STM32F103C8_LAYOUT = Object.freeze({
    flashBase: 0x08000000,
    flashSize: 0x10000,
    sramBase: 0x20000000,
    sramSize: 0x5000,
    agentBase: 0x20000400,
    deviceIdAddress: 0xe0042000,
    uidAddress: 0x1ffff7e8,
    rccCrAddress: 0x40021000,
    rccCfgrAddress: 0x40021004,
    observerMailbox: 0x20000000,
    runtimeMailbox: 0x20000100,
    dhcsr: 0xe000edf0,
    dcrsr: 0xe000edf4,
    dcrdr: 0xe000edf8,
    aircr: 0xe000ed0c,
    vtor: 0xe000ed08,
    expectedDeviceId: 0x20036410,
    hsiHz: 8000000
});

const SRAM_END = STM32F103C8_LAYOUT.sramBase + STM32F103C8_LAYOUT.sramSize;
const WORKSPACE_START = STM32F103C8_LAYOUT.agentBase;
const DHCSR_HALTED = 0x00020000;
const DHCSR_REGISTER_READY = 0x00010000;
const DHCSR_HALT = 0xa05f0003;
const DHCSR_RUN = 0xa05f0001;
const AIRCR_SYSRESETREQ = 0x05fa0004;
const OBSERVER_MAGIC = 0x4350504f;
const RUNTIME_MAGIC = 0x43505254;
const CORE_REGISTERS = [...Array.from({ length: 19 }, (_, index) => index), 20];
const MAX_IMAGE_BYTES = 0x3a00;
const MAX_RESULT_BYTES = 0x1000;
const MAX_TIMEOUT_MS = 30000;
const MAX_RESIDENT_SESSION_MS = 300000;
const RESIDENT_MAGIC = 0x52534d31;
const RESIDENT_MAX_JOBS = 24;
const RESIDENT_REQUEST_CHECKSUM_OFFSET = 500;
const RESIDENT_RESULT_CHECKSUM_OFFSET = 504;
const RESIDENT_ACK_SEQUENCE_OFFSET = 508;

/** @param {Uint8Array} data */
function sha256(data) {
    return createHash("sha256").update(data).digest("hex");
}

/** @param {number} value @param {string} name @param {number} min @param {number} max */
function boundedInteger(value, name, min, max) {
    if (!Number.isInteger(value) || value < min || value > max) throw new RangeError(`${name} must be ${min}-${max}`);
}

/** @param {number} start @param {number} size @param {number} outerStart @param {number} outerEnd */
function contained(start, size, outerStart, outerEnd) {
    return Number.isInteger(start) && Number.isInteger(size) && size > 0 && start >= outerStart && start + size <= outerEnd;
}

/** @param {{image: Buffer, expectedSha256: string, addresses: {loadAddress: number, entryAddress: number, vectorAddress: number, returnTrapAddress: number, bssStart: number, bssLength: number, stackBottom: number, stackPointer: number, resultAddress: number, resultLength: number, completionAddress: number, completionValue: number}, timeoutMs?: number, pollIntervalMs?: number, halfPeriodUs?: number, swdClockHz?: number}} options */
function validateOptions(options) {
    const { image, expectedSha256, addresses } = options;
    if (!Buffer.isBuffer(image) || !image.length || image.length > MAX_IMAGE_BYTES) {
        throw new RangeError(`Agent image must be 1-${MAX_IMAGE_BYTES} bytes`);
    }
    if (!/^[0-9a-f]{64}$/i.test(expectedSha256) || sha256(image) !== expectedSha256.toLowerCase()) {
        throw new Error("Agent image SHA-256 does not match the approved digest");
    }
    if (!addresses || typeof addresses !== "object") throw new TypeError("Agent addresses are required");
    const { loadAddress, entryAddress, vectorAddress, returnTrapAddress, bssStart, bssLength,
        stackBottom, stackPointer, resultAddress, resultLength, completionAddress, completionValue } = addresses;
    for (const [name, value] of Object.entries({ loadAddress, entryAddress, vectorAddress, returnTrapAddress, bssStart,
        bssLength, stackBottom, stackPointer, resultAddress, resultLength, completionAddress, completionValue })) {
        if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) throw new RangeError(`${name} must be a 32-bit integer`);
    }
    const paddedLength = (image.length + 3) & ~3;
    const agentEnd = loadAddress + paddedLength;
    const workspaceEnd = SRAM_END;
    if (loadAddress % 4 || !contained(loadAddress, paddedLength, WORKSPACE_START, workspaceEnd)) {
        throw new RangeError("Agent image must fit the checked STM32F103C8 SRAM workspace");
    }
    if (vectorAddress % 256 || vectorAddress < loadAddress || vectorAddress + 8 > agentEnd) {
        throw new RangeError("Vector table must be 256-byte aligned and contained in the agent image");
    }
    if (entryAddress % 2 !== 1 || (entryAddress & ~1) < loadAddress || (entryAddress & ~1) >= loadAddress + image.length) {
        throw new RangeError("Entry address must be a Thumb address inside the agent image");
    }
    const returnTrapOffset = (returnTrapAddress & ~1) - loadAddress;
    if (returnTrapAddress % 2 !== 1 || returnTrapOffset < 0 || returnTrapOffset + 2 > image.length ||
        image.readUInt16LE(returnTrapOffset) !== 0xbe00) {
        throw new Error("Return trap must be the linker-provided Thumb BKPT instruction inside the agent image");
    }
    if (bssStart % 4 || bssLength % 4 || bssStart < agentEnd || bssStart + bssLength > resultAddress ||
        (bssLength > 0 && !contained(bssStart, bssLength, WORKSPACE_START, workspaceEnd))) {
        throw new RangeError("BSS bounds must be aligned after the image and before the result region");
    }
    if (stackBottom % 8 || stackPointer % 8 || stackBottom < WORKSPACE_START ||
        stackPointer <= stackBottom || stackPointer > workspaceEnd) {
        throw new RangeError("Stack bounds must be aligned and contained in the checked SRAM workspace");
    }
    if (!contained(resultAddress, resultLength, WORKSPACE_START, workspaceEnd) || resultAddress % 4 ||
        resultLength % 4 || resultLength > MAX_RESULT_BYTES ||
        completionAddress % 4 || completionAddress < resultAddress || completionAddress + 4 > resultAddress + resultLength ||
        !Number.isInteger(completionValue) || completionValue <= 0 || completionValue > 0xffffffff) {
        throw new RangeError("Result and completion marker must be aligned inside the checked SRAM workspace");
    }
    if (agentEnd > resultAddress || stackBottom < resultAddress + resultLength || stackPointer !== workspaceEnd) {
        throw new RangeError("Agent image, result, and stack must follow the linker ABI without overlap");
    }
    const vectorOffset = vectorAddress - loadAddress;
    if (image.readUInt32LE(vectorOffset) !== stackPointer || image.readUInt32LE(vectorOffset + 4) !== entryAddress) {
        throw new Error("Agent vector table stack/reset entries do not match the supplied addresses");
    }
    boundedInteger(options.timeoutMs ?? 1000, "Agent timeout", 10, MAX_TIMEOUT_MS);
    boundedInteger(options.pollIntervalMs ?? 2, "Poll interval", 1, 25);
    if (options.swdClockHz !== undefined) {
        boundedInteger(options.swdClockHz, "PIO SWD clock", 1000, 5000000);
        if (options.halfPeriodUs !== undefined) throw new RangeError("Select either SWD half-period or PIO clock");
    } else boundedInteger(options.halfPeriodUs ?? 2, "SWD half-period", 1, 5);
    return { paddedLength, agentEnd };
}

/** @param {import('./index.js').CortexProbe} probe */
function createMemory(probe) {
    return new SwdMemory(probe);
}

/** @param {import('./swd.js').SwdMemory} memory @param {number} timeoutMs @param {number} pollIntervalMs */
async function waitHalt(memory, timeoutMs, pollIntervalMs) {
    const deadline = performance.now() + timeoutMs;
    while (performance.now() < deadline) {
        if ((await memory.read32(STM32F103C8_LAYOUT.dhcsr)) & DHCSR_HALTED) return;
        await delay(pollIntervalMs);
    }
    throw new Error("Cortex-M3 halt timeout");
}

/** @param {import('./swd.js').SwdMemory} memory @param {number} index @param {number} timeoutMs @param {number} pollIntervalMs */
async function readRegister(memory, index, timeoutMs, pollIntervalMs) {
    await memory.write32(STM32F103C8_LAYOUT.dcrsr, index);
    const deadline = performance.now() + timeoutMs;
    while (performance.now() < deadline) {
        if ((await memory.read32(STM32F103C8_LAYOUT.dhcsr)) & DHCSR_REGISTER_READY) {
            return memory.read32(STM32F103C8_LAYOUT.dcrdr);
        }
        await delay(pollIntervalMs);
    }
    throw new Error(`Core register ${index} read timeout`);
}

/** @param {import('./swd.js').SwdMemory} memory @param {number} index @param {number} value @param {number} timeoutMs @param {number} pollIntervalMs */
async function writeRegister(memory, index, value, timeoutMs, pollIntervalMs) {
    await memory.write32(STM32F103C8_LAYOUT.dcrdr, value >>> 0);
    await memory.write32(STM32F103C8_LAYOUT.dcrsr, index | 0x10000);
    const deadline = performance.now() + timeoutMs;
    while (performance.now() < deadline) {
        if ((await memory.read32(STM32F103C8_LAYOUT.dhcsr)) & DHCSR_REGISTER_READY) {
            const actual = await readRegister(memory, index, timeoutMs, pollIntervalMs);
            if (index === 15 ? (actual & ~1) !== (value & ~1) : actual !== (value >>> 0)) {
                throw new Error(`Core register ${index} write verification failed`);
            }
            return;
        }
        await delay(pollIntervalMs);
    }
    throw new Error(`Core register ${index} write timeout`);
}

/** @param {import('./swd.js').SwdMemory} memory @param {number} address @param {Buffer} data */
async function writeBuffer(memory, address, data) {
    for (let offset = 0; offset < data.length; offset += 4) {
        const value = data.readUInt32LE(offset);
        try {
            await memory.write32(address + offset, value);
        } catch (error) {
            if (await memory.read32(address + offset) !== value) throw error;
        }
    }
}

/** @param {import('./swd.js').SwdMemory} memory @param {number} address @param {number} value */
async function writeVerifiedWord(memory, address, value) {
    try {
        await memory.write32(address, value >>> 0);
    } catch (error) {
        if (await memory.read32(address) !== (value >>> 0)) throw error;
    }
    if (await memory.read32(address) !== (value >>> 0)) throw new Error(`SRAM write verification failed at 0x${address.toString(16)}`);
}

/** @param {import('./swd.js').SwdMemory} memory @param {number} timeoutMs @param {number} pollIntervalMs */
async function waitObserver(memory, timeoutMs, pollIntervalMs) {
    const mailbox = STM32F103C8_LAYOUT.observerMailbox;
    const deadline = performance.now() + timeoutMs;
    while (performance.now() < deadline) {
        const data = await memory.readMemory(mailbox, 8);
        if (data.readUInt32LE(0) === OBSERVER_MAGIC && data.readUInt32LE(4) === 1) return;
        await delay(pollIntervalMs);
    }
    throw new Error("Flash observer startup timeout");
}

/** @param {import('./swd.js').SwdMemory} memory @param {number} timeoutMs @param {number} pollIntervalMs */
async function checkObserver(memory, timeoutMs, pollIntervalMs) {
    const requestAddress = STM32F103C8_LAYOUT.observerMailbox + 8;
    const ackAddress = STM32F103C8_LAYOUT.observerMailbox + 12;
    const request = ((await memory.read32(requestAddress)) + 1) >>> 0;
    await writeVerifiedWord(memory, requestAddress, request);
    const deadline = performance.now() + timeoutMs;
    while (performance.now() < deadline) {
        if (await memory.read32(ackAddress) === request) return;
        await delay(pollIntervalMs);
    }
    throw new Error("Flash observer mailbox acknowledgement timeout");
}

/** @param {import('./swd.js').SwdMemory} memory */
async function assertIdleObserver(memory) {
    const data = await memory.readMemory(STM32F103C8_LAYOUT.runtimeMailbox, 216);
    assert.equal(data.readUInt32LE(0), RUNTIME_MAGIC, "Unexpected flash observer runtime ABI");
    assert.equal(data.readUInt32LE(4), 1, "Unexpected flash observer protocol version");
    assert.equal(data.readUInt32LE(8), 4, "Unexpected flash observer queue depth");
    assert.equal(data.readUInt32LE(12), 48, "Unexpected flash observer command size");
    for (let slot = 0; slot < 4; slot++) {
        const offset = 24 + slot * 48;
        assert.equal(data.readUInt32LE(offset), data.readUInt32LE(offset + 24), "Observer queue must be idle before capture");
    }
}

/** @param {import('./swd.js').SwdMemory} memory @param {Buffer} observerImage @param {string} observerSha256 @param {string} expectedUid @param {number} expectedDeviceId @param {number} expectedClockHz */
async function verifyTarget(memory, observerImage, observerSha256, expectedUid, expectedDeviceId, expectedClockHz) {
    const layout = STM32F103C8_LAYOUT;
    assert.equal(await memory.read32(layout.deviceIdAddress), expectedDeviceId, "Unexpected STM32F1 debug ID");
    assert.equal((await memory.readMemory(layout.uidAddress, 12)).toString("hex"), expectedUid.toLowerCase(), "Unexpected STM32 UID");
    const paddedLength = (observerImage.length + 3) & ~3;
    const flash = await memory.readMemory(layout.flashBase, paddedLength);
    assert.ok(flash.subarray(0, observerImage.length).equals(observerImage), "Flash observer image readback mismatch");
    assert.equal(sha256(observerImage), observerSha256.toLowerCase(), "Flash observer digest mismatch");
    const rccCr = await memory.read32(layout.rccCrAddress);
    const rccCfgr = await memory.read32(layout.rccCfgrAddress);
    if (!(rccCr & 2) || (rccCfgr & 0x0c) !== 0 || ((rccCfgr >>> 4) & 0x0f) !== 0) {
        throw new Error("STM32 clock must use ready 8 MHz HSI with undivided AHB");
    }
    assert.equal(expectedClockHz, layout.hsiHz, "Expected target clock must match the checked HSI layout");
    await waitObserver(memory, 1000, 2);
    return Object.freeze({ rccCr, rccCfgr });
}

/** @param {{memory: import('./swd.js').SwdMemory, registers: number[], vtor: number, sram: Buffer, timeoutMs: number, pollIntervalMs: number, observerTimeoutMs: number, observerImage: Buffer, observerSha256: string, expectedUid: string, expectedDeviceId: number, expectedClockHz: number}} state */
async function restoreSram(memory, sram, timeoutMs, pollIntervalMs) {
    if (!((await memory.read32(STM32F103C8_LAYOUT.dhcsr)) & DHCSR_HALTED)) {
        await memory.write32(STM32F103C8_LAYOUT.dhcsr, DHCSR_HALT);
        await waitHalt(memory, timeoutMs, pollIntervalMs);
    }
    await writeBuffer(memory, STM32F103C8_LAYOUT.sramBase, sram);
    assert.ok((await memory.readMemory(STM32F103C8_LAYOUT.sramBase, sram.length)).equals(sram), "Full SRAM restore verification failed");
}

async function restoreAndResume(state) {
    const { memory, registers, vtor, sram, timeoutMs, pollIntervalMs, observerTimeoutMs,
        observerImage, observerSha256, expectedUid, expectedDeviceId, expectedClockHz } = state;
    await restoreSram(memory, sram, timeoutMs, pollIntervalMs);
    await memory.write32(STM32F103C8_LAYOUT.vtor, vtor);
    for (const index of [20, 17, 18, ...Array.from({ length: 13 }, (_, i) => i), 13, 14, 16, 15]) {
        await writeRegister(memory, index, registers[index], timeoutMs, pollIntervalMs);
    }
    await memory.write32(STM32F103C8_LAYOUT.dhcsr, DHCSR_RUN);
    await verifyTarget(memory, observerImage, observerSha256, expectedUid, expectedDeviceId, expectedClockHz);
    await checkObserver(memory, observerTimeoutMs, pollIntervalMs);
}

/** @param {{memory: import('./swd.js').SwdMemory, observerImage: Buffer, observerSha256: string, expectedUid: string, expectedDeviceId: number, expectedClockHz: number, timeoutMs: number, pollIntervalMs: number, observerTimeoutMs: number}} options */
async function resetToObserver(options) {
    const { memory, observerImage, observerSha256, expectedUid, expectedDeviceId, expectedClockHz,
        timeoutMs, pollIntervalMs, observerTimeoutMs } = options;
    await memory.write32(STM32F103C8_LAYOUT.aircr, AIRCR_SYSRESETREQ);
    await waitObserver(memory, timeoutMs, pollIntervalMs);
    await verifyTarget(memory, observerImage, observerSha256, expectedUid, expectedDeviceId, expectedClockHz);
    await checkObserver(memory, observerTimeoutMs, pollIntervalMs);
}

/** @param {number} checksum @param {number} value */
function checksumWord(checksum, value) {
    for (let shift = 0; shift < 32; shift += 8) {
        checksum ^= (value >>> shift) & 0xff;
        checksum = Math.imul(checksum, 16777619) >>> 0;
    }
    return checksum;
}

/** @param {Buffer} mailbox */
function residentRequestChecksum(mailbox) {
    let checksum = 2166136261;
    for (const offset of [4, 8, 12, 24, 28, 32, 36]) {
        checksum = checksumWord(checksum, mailbox.readUInt32LE(offset));
    }
    for (let offset = 48; offset < 112; offset += 4) {
        checksum = checksumWord(checksum, mailbox.readUInt32LE(offset));
    }
    return checksum;
}

/** @param {Buffer} mailbox */
function residentResultChecksum(mailbox) {
    let checksum = 2166136261;
    for (let offset = 4; offset < 48; offset += 4) {
        checksum = checksumWord(checksum, mailbox.readUInt32LE(offset));
    }
    for (let offset = 48; offset < 496; offset += 4) {
        checksum = checksumWord(checksum, mailbox.readUInt32LE(offset));
    }
    return checksumWord(checksum, mailbox.readUInt32LE(RESIDENT_REQUEST_CHECKSUM_OFFSET));
}

/** @param {Array<{mode: number, seed?: number, seedMode?: number, cases: Array<{itemCount: number, repetitions: number}>}>} jobs */
function normalizeResidentJobs(jobs) {
    if (!Array.isArray(jobs) || jobs.length < 1 || jobs.length > RESIDENT_MAX_JOBS) {
        throw new RangeError(`Resident jobs must contain 1-${RESIDENT_MAX_JOBS} requests`);
    }
    return jobs.map((job, jobIndex) => {
        if (!job || ![1, 2, 3, 4].includes(job.mode) || !Array.isArray(job.cases) || job.cases.length < 1 || job.cases.length > 8) {
            throw new RangeError(`Resident job ${jobIndex} must have mode 1-4 and 1-8 cases`);
        }
        const seed = job.seed ?? 0;
        const seedMode = job.seedMode ?? 0;
        boundedInteger(seed, `Resident job ${jobIndex} seed`, 0, 0xffffffff);
        boundedInteger(seedMode, `Resident job ${jobIndex} seed mode`, 0, 1);
        if ((job.mode === 1 && (seed === 0 || seedMode > 1)) ||
            (job.mode !== 1 && (seed !== 0 || seedMode !== 0))) {
            throw new RangeError(`Resident job ${jobIndex} has an invalid mode/seed combination`);
        }
        const cases = job.cases.map((entry, caseIndex) => {
            if (job.mode === 4 && (![0, 8, 16, 32].includes(entry?.itemCount) || entry.repetitions !== 1)) {
                throw new RangeError(`Resident job ${jobIndex} case ${caseIndex} has an invalid DWT length`);
            }
            const maximum = job.mode === 1 ? 256 : 8192;
            const minimum = job.mode === 1 ? 1 : job.mode === 4 ? 0 : 8;
            boundedInteger(entry?.itemCount, `Resident job ${jobIndex} case ${caseIndex} item count`, minimum, maximum);
            boundedInteger(entry?.repetitions, `Resident job ${jobIndex} case ${caseIndex} repetitions`, 1,
                job.mode === 3 ? 0x7ff : 8);
            return Object.freeze({ itemCount: entry.itemCount, repetitions: entry.repetitions });
        });
        return Object.freeze({ mode: job.mode, seed, seedMode, cases: Object.freeze(cases) });
    });
}

/** @param {{mode: number, seed: number, seedMode: number, cases: Array<{itemCount: number, repetitions: number}>}} job @param {number} sequence @param {number} previousSequence */
function buildResidentRequest(job, sequence, previousSequence) {
    const request = Buffer.alloc(512);
    request.writeUInt32LE(1, 4);
    request.writeUInt32LE(request.length, 8);
    request.writeUInt32LE(sequence, 12);
    request.writeUInt32LE(job.mode, 24);
    request.writeUInt32LE(job.seed, 28);
    request.writeUInt32LE(job.seedMode, 32);
    request.writeUInt32LE(job.cases.length, 36);
    request.writeUInt32LE(8000000, 40);
    request.writeUInt32LE(job.mode === 1 ? 1 : 0, 44);
    job.cases.forEach(({ itemCount, repetitions }, index) => {
        request.writeUInt32LE(itemCount, 48 + index * 8);
        request.writeUInt32LE(repetitions, 52 + index * 8);
    });
    request.writeUInt32LE(RESIDENT_MAGIC, 496);
    request.writeUInt32LE(residentRequestChecksum(request), RESIDENT_REQUEST_CHECKSUM_OFFSET);
    request.writeUInt32LE(previousSequence, RESIDENT_ACK_SEQUENCE_OFFSET);
    request.writeUInt32LE(previousSequence, 12);
    return request;
}

/** @param {import('./swd.js').SwdMemory} memory @param {number} resultAddress @param {number} completionValue @param {number} deadline @param {number} pollIntervalMs @param {number} sessionDeadline */
async function waitResidentResult(memory, resultAddress, completionValue, deadline, pollIntervalMs, sessionDeadline) {
    while (performance.now() < deadline) {
        if (await memory.read32(resultAddress) === completionValue) {
            const readStarted = performance.now();
            const response = await memory.readMemory(resultAddress, 512);
            return { response, resultReadMs: performance.now() - readStarted };
        }
        if ((await memory.read32(STM32F103C8_LAYOUT.dhcsr)) & DHCSR_HALTED) {
            throw new Error("Resident SRAM agent halted before publishing a job result");
        }
        await delay(Math.min(pollIntervalMs, Math.max(1, deadline - performance.now())));
    }
    throw new Error(performance.now() >= sessionDeadline ? "SRAM resident session deadline exceeded" : "SRAM resident job timeout");
}

/** @param {import('./swd.js').SwdMemory} memory @param {number} resultAddress @param {number} pollIntervalMs */
async function stopResidentSession(memory, resultAddress, pollIntervalMs) {
    await writeVerifiedWord(memory, resultAddress + 496, 0);
    try {
        await waitHalt(memory, 250, pollIntervalMs);
    } catch {
        await memory.write32(STM32F103C8_LAYOUT.dhcsr, DHCSR_HALT);
        await waitHalt(memory, 2000, pollIntervalMs);
    }
}

/** @param {import('./swd.js').SwdMemory} memory @param {object} addresses @param {Array<{mode: number, seed: number, seedMode: number, cases: Array<{itemCount: number, repetitions: number}>}>} jobs @param {number} jobTimeoutMs @param {number} sessionTimeoutMs @param {number} pollIntervalMs
 * @param {ReturnType<typeof import('./campaign-progress.js').createCampaignProgress>} [progress] */
async function executeResidentJobs(memory, addresses, jobs, jobTimeoutMs, sessionTimeoutMs, pollIntervalMs, progress) {
    const sessionStarted = performance.now();
    const sessionDeadline = sessionStarted + sessionTimeoutMs;
    const jobResults = [];
    let previousSequence = 0;
    let mailboxTransferMs = 0;
    let requestBytes = 0;
    let resultBytes = 0;

    for (const [index, job] of jobs.entries()) {
        if (performance.now() >= sessionDeadline) throw new Error("SRAM resident session deadline exceeded");
        const sequence = index + 1;
        const label = `resident job ${sequence}/${jobs.length}, seed ${job.seed}`;
        progress?.phase(`preparing ${label}`, sessionDeadline);
        const request = buildResidentRequest(job, sequence, previousSequence);
        const requestWriteStarted = performance.now();
        await writeBuffer(memory, addresses.resultAddress, request);
        const requestWriteMs = performance.now() - requestWriteStarted;
        const requestVerifyStarted = performance.now();
        assert.ok((await memory.readMemory(addresses.resultAddress, request.length)).equals(request),
            `Resident request ${sequence} readback mismatch`);
        const requestVerifyMs = performance.now() - requestVerifyStarted;

        const commitStarted = performance.now();
        await writeVerifiedWord(memory, addresses.resultAddress + 12, sequence);
        if (index === 0) {
            await memory.write32(STM32F103C8_LAYOUT.vtor, addresses.vectorAddress);
            await writeRegister(memory, 20, 0, 1000, pollIntervalMs);
            await writeRegister(memory, 17, addresses.stackPointer, 1000, pollIntervalMs);
            await writeRegister(memory, 13, addresses.stackPointer, 1000, pollIntervalMs);
            await writeRegister(memory, 14, addresses.returnTrapAddress, 1000, pollIntervalMs);
            await writeRegister(memory, 16, 0x01000000, 1000, pollIntervalMs);
            await writeRegister(memory, 15, addresses.entryAddress, 1000, pollIntervalMs);
            await memory.write32(STM32F103C8_LAYOUT.dhcsr, DHCSR_RUN);
        }

        const deadline = Math.min(performance.now() + jobTimeoutMs, sessionDeadline);
        progress?.phase(`running ${label}`, deadline);
        const { response, resultReadMs } = await waitResidentResult(memory, addresses.resultAddress, addresses.completionValue,
            deadline, pollIntervalMs, sessionDeadline);
        progress?.phase(`checking ${label}`, sessionDeadline);
        const roundTripMs = performance.now() - commitStarted;
        assert.equal(response.readUInt32LE(12), sequence, "Resident response sequence mismatch");
        assert.equal(response.readUInt32LE(496), RESIDENT_MAGIC, "Resident session marker was lost");
        assert.equal(response.readUInt32LE(500), request.readUInt32LE(500), "Resident request checksum changed");
        assert.equal(response.readUInt32LE(508), sequence, "Resident acknowledged sequence mismatch");
        assert.equal(response.readUInt32LE(504), residentResultChecksum(response), "Resident result checksum mismatch");
        const status = response.readUInt32LE(20);
        if (response.readUInt32LE(16) !== 2 || status !== 0) {
            throw new Error(`Resident SRAM job ${sequence} failed with state ${response.readUInt32LE(16)} status ${status}`);
        }
        for (let caseIndex = 0; caseIndex < job.cases.length; caseIndex++) {
            const caseStatus = response.readUInt32LE(112 + caseIndex * 48 + 12);
            if (caseStatus !== 0) throw new Error(`Resident SRAM job ${sequence} case ${caseIndex} failed with status ${caseStatus}`);
        }

        const expectedRequest = Buffer.from(request);
        expectedRequest.writeUInt32LE(sequence, 12);
        const wireMs = requestWriteMs + requestVerifyMs + resultReadMs;
        mailboxTransferMs += wireMs;
        requestBytes += request.length;
        resultBytes += response.length;
        jobResults.push(Object.freeze({ sequence, mode: job.mode, caseCount: job.cases.length,
            requestChecksum: request.readUInt32LE(500), resultChecksum: response.readUInt32LE(504),
            requestBytes: request.length, resultBytes: response.length, requestWriteMs, requestVerifyMs,
            resultReadMs, roundTripMs,
            request: expectedRequest, result: response }));
        previousSequence = sequence;
    }

    await stopResidentSession(memory, addresses.resultAddress, pollIntervalMs);
    const elapsedMs = performance.now() - sessionStarted;
    const payloadBytes = requestBytes + resultBytes;
    return Object.freeze({ protocolVersion: 1, maxJobs: RESIDENT_MAX_JOBS, jobCount: jobResults.length,
        elapsedMs, requestBytes, resultBytes, payloadBytes, mailboxTransferMs,
        payloadBytesPerSecond: mailboxTransferMs > 0 ? payloadBytes * 1000 / mailboxTransferMs : null,
        endToEndPayloadBytesPerSecond: elapsedMs > 0 ? payloadBytes * 1000 / elapsedMs : null,
        jobsPerSecond: elapsedMs > 0 ? jobResults.length * 1000 / elapsedMs : null,
        jobs: Object.freeze(jobResults) });
}

/**
 * @param {{serial: string, image: Buffer, expectedAgentSha256: string, observerImage: Buffer, observerSha256: string,
 * expectedUid: string, expectedProbeProfile?: string, expectedDeviceId?: number, expectedClockHz?: number, addresses: {loadAddress: number, entryAddress: number,
 * vectorAddress: number, returnTrapAddress: number, bssStart: number, bssLength: number, stackBottom: number,
 * stackPointer: number, resultAddress: number, resultLength: number,
 * completionAddress: number, completionValue: number}, memory?: import('./swd.js').SwdMemory,
 * connect?: (options: {serial: string}) => Promise<import('./index.js').CortexProbe>, halfPeriodUs?: number, swdClockHz?: number,
 * timeoutMs?: number, pollIntervalMs?: number, observerTimeoutMs?: number,
 * request?: Buffer, quietMs?: number, beforeObserverResume?: (memory: import('./swd.js').SwdMemory) => Promise<void>,
 * afterAgentStart?: (memory: import('./swd.js').SwdMemory) => Promise<void>, resetObserverAfterAgent?: boolean, discardSramOnReset?: boolean,
 * progress?: ReturnType<typeof import('./campaign-progress.js').createCampaignProgress>}} options
 */
async function runSramAgentTransaction(options, residentJobs = null) {
    if (!options || !/^[0-9a-f]{16}$/i.test(options.serial ?? "")) throw new Error("Select one explicit 16-hex-digit probe serial");
    if (!Buffer.isBuffer(options.observerImage) || options.observerImage.length < 4 || options.observerImage.length > STM32F103C8_LAYOUT.flashSize) {
        throw new RangeError("Observer image must fit STM32F103C8 flash");
    }
    if (!/^[0-9a-f]{64}$/i.test(options.observerSha256 ?? "") || sha256(options.observerImage) !== options.observerSha256.toLowerCase()) {
        throw new Error("Observer image SHA-256 does not match the pinned digest");
    }
    if (!/^[0-9a-f]{24}$/i.test(options.expectedUid ?? "")) throw new Error("Expected STM32 UID must be 12 bytes of hex");
    const expectedDeviceId = options.expectedDeviceId ?? STM32F103C8_LAYOUT.expectedDeviceId;
    const expectedClockHz = options.expectedClockHz ?? STM32F103C8_LAYOUT.hsiHz;
    const timeoutMs = options.timeoutMs ?? 1000;
    const pollIntervalMs = options.pollIntervalMs ?? 2;
    const observerTimeoutMs = options.observerTimeoutMs ?? 1000;
    const quietMs = options.quietMs ?? 0;
    const jobTimeoutMs = options.jobTimeoutMs ?? 5000;
    const sessionTimeoutMs = options.sessionTimeoutMs ?? 60000;
    if (options.discardSramOnReset && (!options.resetObserverAfterAgent || typeof options.beforeObserverResume !== "function")) {
        throw new Error("Discarding SRAM requires an explicit observer reset and pre-resume verification");
    }
    boundedInteger(quietMs, "Quiet interval", 0, timeoutMs - 1);
    boundedInteger(observerTimeoutMs, "Observer timeout", 10, 5000);
    if (residentJobs) {
        boundedInteger(jobTimeoutMs, "Resident job timeout", 10, MAX_TIMEOUT_MS);
        boundedInteger(sessionTimeoutMs, "Resident session timeout", 10, MAX_RESIDENT_SESSION_MS);
        if (options.request !== undefined) throw new Error("Resident sessions use jobs instead of a one-shot request");
        if (!options.addresses || options.addresses.resultLength !== 512 ||
            options.addresses.completionAddress !== options.addresses.resultAddress) {
            throw new RangeError("Resident sessions require the 512-byte ABI-v1 mailbox result window");
        }
    }
    const { paddedLength } = validateOptions({ ...options, expectedSha256: options.expectedAgentSha256 });
    const { request, progress } = options;
    if (!residentJobs && request && (!Buffer.isBuffer(request) || request.length !== options.addresses.resultLength ||
        request.readUInt32LE(options.addresses.completionAddress - options.addresses.resultAddress) !== 0)) {
        throw new Error("Agent request must fill the result window and leave its completion word clear");
    }
    const swdOptions = options.swdClockHz === undefined ? { halfPeriodUs: options.halfPeriodUs ?? 2 } : { clockHz: options.swdClockHz };

    let probe = options.memory?.probe;
    let memory = options.memory;
    let ownsProbe = false;
    let halted = false;
    let haltRequested = false;
    let modified = false;
    let sramSnapshot = null;
    let savedRegisters = null;
    let savedVtor = 0;
    let resultBytes = null;
    let residentResult = null;
    let upload;
    let clockSnapshot;
    let transactionError = null;
    let cleanupError = null;
    let cleanup = "not-started";

    try {
        progress?.phase(options.discardSramOnReset ? "fixture preflight (SRAM will be discarded)" : "fixture preflight and SRAM snapshot");
        if (!memory) {
            probe = await (options.connect ?? (args => CortexProbe.connect(args)))({ serial: options.serial });
            memory = createMemory(probe);
            ownsProbe = true;
            if (progress) {
                if (!options.connect) progress.response();
                probe.on("response", progress.response);
            }
        }
        await memory.open(swdOptions);
        const probeInfo = await memory.probe.system.info();
        const capabilities = await memory.probe.system.capabilities();
        if (probeInfo.profile !== (options.expectedProbeProfile ?? "blackpill-bluepill-profile-a") || capabilities.swd !== true) {
            throw new Error("Expected connected SWD probe profile");
        }
        clockSnapshot = await verifyTarget(memory, options.observerImage, options.observerSha256, options.expectedUid,
            expectedDeviceId, expectedClockHz);
        await checkObserver(memory, observerTimeoutMs, pollIntervalMs);
        await assertIdleObserver(memory);

        haltRequested = true;
        await memory.write32(STM32F103C8_LAYOUT.dhcsr, DHCSR_HALT);
        await waitHalt(memory, 2000, pollIntervalMs);
        halted = true;
        haltRequested = false;
        if (!options.discardSramOnReset) {
            savedRegisters = [];
            for (const index of CORE_REGISTERS) {
                savedRegisters[index] = await readRegister(memory, index, 1000, pollIntervalMs);
            }
            savedVtor = await memory.read32(STM32F103C8_LAYOUT.vtor);
            sramSnapshot = await memory.readMemory(STM32F103C8_LAYOUT.sramBase, STM32F103C8_LAYOUT.sramSize);
        }

        progress?.phase("uploading and verifying fixture");
        const paddedImage = Buffer.alloc(paddedLength);
        options.image.copy(paddedImage);
        modified = true;
        const uploadStarted = performance.now();
        await writeBuffer(memory, options.addresses.loadAddress, paddedImage);
        if ("flushWrites" in memory && typeof memory.flushWrites === "function") await memory.flushWrites();
        const readbackStarted = performance.now();
        assert.ok((await memory.readMemory(options.addresses.loadAddress, paddedLength)).equals(paddedImage), "Agent image readback mismatch");
        const writeMs = readbackStarted - uploadStarted;
        const readMs = performance.now() - readbackStarted;
        upload = { bytes: paddedLength, writeMs, readMs,
            writeBytesPerSecond: writeMs > 0 ? paddedLength * 1000 / writeMs : null,
            readBytesPerSecond: readMs > 0 ? paddedLength * 1000 / readMs : null };
        if (options.addresses.bssLength) {
            const emptyBss = Buffer.alloc(options.addresses.bssLength);
            await writeBuffer(memory, options.addresses.bssStart, emptyBss);
            assert.ok((await memory.readMemory(options.addresses.bssStart, emptyBss.length)).equals(emptyBss), "BSS clear verification failed");
        }
        if (residentJobs) {
            residentResult = await executeResidentJobs(memory, options.addresses, residentJobs,
                jobTimeoutMs, sessionTimeoutMs, pollIntervalMs, progress);
        } else {
            const requestBytes = request ?? Buffer.alloc(options.addresses.resultLength);
            await writeBuffer(memory, options.addresses.resultAddress, requestBytes);
            assert.ok((await memory.readMemory(options.addresses.resultAddress, requestBytes.length)).equals(requestBytes), "Agent request readback mismatch");
            await memory.write32(STM32F103C8_LAYOUT.vtor, options.addresses.vectorAddress);
            await writeRegister(memory, 20, 0, 1000, pollIntervalMs);
            await writeRegister(memory, 17, options.addresses.stackPointer, 1000, pollIntervalMs);
            await writeRegister(memory, 13, options.addresses.stackPointer, 1000, pollIntervalMs);
            await writeRegister(memory, 14, options.addresses.returnTrapAddress, 1000, pollIntervalMs);
            await writeRegister(memory, 16, 0x01000000, 1000, pollIntervalMs);
            await writeRegister(memory, 15, options.addresses.entryAddress, 1000, pollIntervalMs);
            await memory.write32(STM32F103C8_LAYOUT.dhcsr, DHCSR_RUN);
            halted = false;

            const deadline = performance.now() + timeoutMs;
            progress?.phase("running fixture", deadline);
            await options.afterAgentStart?.(memory);
            if (quietMs) await delay(quietMs);
            let stopped = false;
            while (performance.now() < deadline) {
                if ((await memory.read32(STM32F103C8_LAYOUT.dhcsr)) & DHCSR_HALTED) {
                    halted = true;
                    stopped = true;
                    break;
                }
                if (await memory.read32(options.addresses.completionAddress) === options.addresses.completionValue) {
                    haltRequested = true;
                    await memory.write32(STM32F103C8_LAYOUT.dhcsr, DHCSR_HALT);
                    await waitHalt(memory, 2000, pollIntervalMs);
                    halted = true;
                    haltRequested = false;
                    stopped = true;
                    break;
                }
                await delay(pollIntervalMs);
            }
            if (!stopped) throw new Error("SRAM agent execution timeout");
            if (await memory.read32(options.addresses.completionAddress) !== options.addresses.completionValue) {
                throw new Error("SRAM agent halted without publishing its completion marker");
            }
            progress?.phase("reading fixture result");
            resultBytes = await memory.readMemory(options.addresses.resultAddress, options.addresses.resultLength);
        }
    } catch (error) {
        transactionError = error;
        progress?.failure(error);
    }

    if (memory && (halted || haltRequested || modified)) {
        progress?.phase(options.discardSramOnReset ? "verifying flash and resetting observer" : "restoring target and verifying observer");
        try {
            if (modified && options.resetObserverAfterAgent) {
                if (!((await memory.read32(STM32F103C8_LAYOUT.dhcsr)) & DHCSR_HALTED)) {
                    await memory.write32(STM32F103C8_LAYOUT.dhcsr, DHCSR_HALT);
                    await waitHalt(memory, 2000, pollIntervalMs);
                }
                await options.beforeObserverResume?.(memory);
                if (!options.discardSramOnReset) {
                    assert.ok(sramSnapshot, "Missing fixture SRAM snapshot");
                    await restoreSram(memory, sramSnapshot, 2000, pollIntervalMs);
                }
                await resetToObserver({ memory, observerImage: options.observerImage, observerSha256: options.observerSha256,
                    expectedUid: options.expectedUid, expectedDeviceId, expectedClockHz, timeoutMs: 5000,
                    pollIntervalMs, observerTimeoutMs });
                assert.ok((await memory.read32(0x40022010)) & 0x80, "Observer flash controller is not locked");
                cleanup = options.discardSramOnReset ? "sram-discarded-locked-pinned-flash-observer-reset-and-acknowledged" :
                    "full-sram-restored-and-locked-pinned-flash-observer-acknowledged";
            } else if (modified && sramSnapshot && savedRegisters) {
                await options.beforeObserverResume?.(memory);
                await restoreAndResume({ memory, registers: savedRegisters, vtor: savedVtor, sram: sramSnapshot,
                    timeoutMs: 2000, pollIntervalMs, observerTimeoutMs, observerImage: options.observerImage,
                    observerSha256: options.observerSha256, expectedUid: options.expectedUid,
                    expectedDeviceId, expectedClockHz });
                cleanup = "full-sram-and-core-restored-flash-observer-acknowledged";
            } else {
                await memory.write32(STM32F103C8_LAYOUT.dhcsr, DHCSR_RUN);
                await checkObserver(memory, observerTimeoutMs, pollIntervalMs);
                cleanup = "resumed-before-agent-modification";
            }
            halted = false;
            haltRequested = false;
            progress?.phase(`restoration complete: ${cleanup}`);
        } catch (error) {
            progress?.phase("restoration failed; recovering pinned observer");
            try {
                await options.beforeObserverResume?.(memory);
                await resetToObserver({ memory, observerImage: options.observerImage, observerSha256: options.observerSha256,
                    expectedUid: options.expectedUid, expectedDeviceId, expectedClockHz, timeoutMs: 5000,
                    pollIntervalMs, observerTimeoutMs });
                cleanup = "reset-to-pinned-flash-observer";
                progress?.phase(`recovery complete: ${cleanup}`);
                cleanupError = new Error(`SRAM/core restoration failed; pinned flash observer reset and verified: ${error instanceof Error ? error.message : String(error)}`);
            } catch (recoveryError) {
                cleanupError = new AggregateError([error, recoveryError], "SRAM/core restore and pinned flash observer recovery failed");
                cleanup = "FAILED-target-state-unknown";
            }
        }
    }

    if (memory) {
        try { await memory.close(); }
        catch (error) { cleanupError ??= error; }
    }
    if (ownsProbe && probe) {
        try { await probe.close(); }
        catch (error) { cleanupError ??= error; }
        if (progress) probe.off("response", progress.response);
    }
    if (transactionError && cleanupError) throw new AggregateError([transactionError, cleanupError], `SRAM agent failed; cleanup: ${cleanup}`);
    if (transactionError) throw transactionError;
    if (cleanupError) throw cleanupError;
    if (residentJobs) assert.ok(residentResult, "Resident results were not captured");
    else assert.ok(resultBytes, "Agent result was not captured");
    return Object.freeze({
        agentSha256: sha256(options.image),
        observerSha256: options.observerSha256.toLowerCase(),
        target: Object.freeze({ deviceId: expectedDeviceId, uid: options.expectedUid.toLowerCase(), systemClockHz: expectedClockHz }),
        swd: Object.freeze({ ...swdOptions, ...(typeof memory.clockHz === "number" && typeof memory.clockReductions === "number" ? {
            effectiveRequestedClockHz: memory.clockHz, clockReductions: memory.clockReductions
        } : {}) }),
        clockSnapshot,
        upload,
        ...(residentResult ? { resident: residentResult } : { result: resultBytes }),
        cleanup
    });
}

/**
 * Run one approved, pinned Thumb agent once from SRAM. Its all-zero reserved mailbox words retain ABI-v1 behavior.
 * @param {Parameters<typeof runSramAgentTransaction>[0]} options
 */
export async function runSramAgent(options) {
    return runSramAgentTransaction(options);
}

/**
 * Run bounded jobs through one uploaded agent image, checking every sequence and mailbox checksum before the next job.
 * The mailbox uses ABI v1: reserved[0] is 0x52534d31, reserved[1] is the request FNV-1a checksum,
 * reserved[2] is the result FNV-1a checksum, and reserved[3] acknowledges the completed sequence.
 * The request checksum covers ABI version, mailbox size, sequence, mode, seed, seed mode, case count, and all eight cases.
 * The result checksum covers ABI version, mailbox size, sequence, state, status, mode, seed, seed mode,
 * case count, HCLK, PRNG version, all eight cases/results, and the request checksum, as little-endian uint32 words.
 * One-shot calls retain the original all-zero reserved-word behavior.
 * @param {{serial: string, image: Buffer, expectedAgentSha256: string, observerImage: Buffer, observerSha256: string,
 * expectedUid: string, expectedDeviceId?: number, expectedClockHz?: number, addresses: Parameters<typeof runSramAgentTransaction>[0]['addresses'],
 * memory?: import('./swd.js').SwdMemory, connect?: (options: {serial: string}) => Promise<import('./index.js').CortexProbe>,
 * halfPeriodUs?: number, swdClockHz?: number, timeoutMs?: number, pollIntervalMs?: number, observerTimeoutMs?: number,
 * jobTimeoutMs?: number, sessionTimeoutMs?: number,
 * jobs: Array<{mode: 1|2|3|4, seed?: number, seedMode?: 0|1, cases: Array<{itemCount: number, repetitions: number}>}>}} options
 * @example
 * await runSramAgentResident({...pinnedTargetOptions, jobs: [
 *   {mode: 1, seed: 0x6d2b79f5, cases: [{itemCount: 31, repetitions: 2}]},
 *   {mode: 2, cases: [{itemCount: 64, repetitions: 2}]},
 *   {mode: 1, seed: 0x6d2b79f5, cases: [{itemCount: 31, repetitions: 2}]}
 * ]});
 */
export async function runSramAgentResident(options) {
    if (!options || !Array.isArray(options.jobs)) throw new TypeError("Resident jobs are required");
    const jobs = normalizeResidentJobs(options.jobs);
    return runSramAgentTransaction(options, jobs);
}