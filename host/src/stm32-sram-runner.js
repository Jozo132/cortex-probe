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

/** @param {{image: Buffer, expectedSha256: string, addresses: {loadAddress: number, entryAddress: number, vectorAddress: number, returnTrapAddress: number, bssStart: number, bssLength: number, stackBottom: number, stackPointer: number, resultAddress: number, resultLength: number, completionAddress: number, completionValue: number}, timeoutMs?: number, pollIntervalMs?: number, halfPeriodUs?: number}} options */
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
    boundedInteger(options.halfPeriodUs ?? 2, "SWD half-period", 1, 5);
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
}

/** @param {{memory: import('./swd.js').SwdMemory, registers: number[], vtor: number, sram: Buffer, timeoutMs: number, pollIntervalMs: number, observerTimeoutMs: number, observerImage: Buffer, observerSha256: string, expectedUid: string, expectedDeviceId: number, expectedClockHz: number}} state */
async function restoreAndResume(state) {
    const { memory, registers, vtor, sram, timeoutMs, pollIntervalMs, observerTimeoutMs,
        observerImage, observerSha256, expectedUid, expectedDeviceId, expectedClockHz } = state;
    if (!((await memory.read32(STM32F103C8_LAYOUT.dhcsr)) & DHCSR_HALTED)) {
        await memory.write32(STM32F103C8_LAYOUT.dhcsr, DHCSR_HALT);
        await waitHalt(memory, timeoutMs, pollIntervalMs);
    }
    await writeBuffer(memory, STM32F103C8_LAYOUT.sramBase, sram);
    assert.ok((await memory.readMemory(STM32F103C8_LAYOUT.sramBase, sram.length)).equals(sram), "Full SRAM restore verification failed");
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

/**
 * Run one approved Thumb agent from SRAM. The caller owns the payload ABI and must pin both images.
 * @param {{serial: string, image: Buffer, expectedAgentSha256: string, observerImage: Buffer, observerSha256: string,
 * expectedUid: string, expectedDeviceId?: number, expectedClockHz?: number, addresses: {loadAddress: number, entryAddress: number,
 * vectorAddress: number, returnTrapAddress: number, bssStart: number, bssLength: number, stackBottom: number,
 * stackPointer: number, resultAddress: number, resultLength: number,
 * completionAddress: number, completionValue: number}, memory?: import('./swd.js').SwdMemory,
 * connect?: (options: {serial: string}) => Promise<import('./index.js').CortexProbe>, halfPeriodUs?: number,
 * timeoutMs?: number, pollIntervalMs?: number, observerTimeoutMs?: number,
 * request?: Buffer, quietMs?: number}} options
 */
export async function runSramAgent(options) {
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
    boundedInteger(quietMs, "Quiet interval", 0, timeoutMs - 1);
    boundedInteger(observerTimeoutMs, "Observer timeout", 10, 5000);
    const { paddedLength } = validateOptions({ ...options, expectedSha256: options.expectedAgentSha256 });
    const { request } = options;
    if (request && (!Buffer.isBuffer(request) || request.length !== options.addresses.resultLength ||
        request.readUInt32LE(options.addresses.completionAddress - options.addresses.resultAddress) !== 0)) {
        throw new Error("Agent request must fill the result window and leave its completion word clear");
    }
    const expectedHalfPeriodUs = options.halfPeriodUs ?? 2;
    boundedInteger(expectedHalfPeriodUs, "SWD half-period", 1, 5);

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
    let upload;
    let transactionError = null;
    let cleanupError = null;
    let cleanup = "not-started";

    try {
        if (!memory) {
            probe = await (options.connect ?? (args => CortexProbe.connect(args)))({ serial: options.serial });
            memory = createMemory(probe);
            ownsProbe = true;
        }
        await memory.open({ halfPeriodUs: expectedHalfPeriodUs });
        const probeInfo = await memory.probe.system.info();
        const capabilities = await memory.probe.system.capabilities();
        if (probeInfo.profile !== "blackpill-bluepill-profile-a" || capabilities.swd !== true) {
            throw new Error("Connected Profile A SWD probe is required");
        }
        await verifyTarget(memory, options.observerImage, options.observerSha256, options.expectedUid,
            expectedDeviceId, expectedClockHz);
        await checkObserver(memory, observerTimeoutMs, pollIntervalMs);
        await assertIdleObserver(memory);

        haltRequested = true;
        await memory.write32(STM32F103C8_LAYOUT.dhcsr, DHCSR_HALT);
        await waitHalt(memory, 2000, pollIntervalMs);
        halted = true;
        haltRequested = false;
        savedRegisters = [];
        for (const index of CORE_REGISTERS) {
            savedRegisters[index] = await readRegister(memory, index, 1000, pollIntervalMs);
        }
        savedVtor = await memory.read32(STM32F103C8_LAYOUT.vtor);
        sramSnapshot = await memory.readMemory(STM32F103C8_LAYOUT.sramBase, STM32F103C8_LAYOUT.sramSize);

        const paddedImage = Buffer.alloc(paddedLength);
        options.image.copy(paddedImage);
        modified = true;
        const uploadStarted = performance.now();
        await writeBuffer(memory, options.addresses.loadAddress, paddedImage);
        const readbackStarted = performance.now();
        assert.ok((await memory.readMemory(options.addresses.loadAddress, paddedLength)).equals(paddedImage), "Agent image readback mismatch");
        upload = { bytes: paddedLength, writeMs: readbackStarted - uploadStarted, readMs: performance.now() - readbackStarted };
        if (options.addresses.bssLength) {
            const emptyBss = Buffer.alloc(options.addresses.bssLength);
            await writeBuffer(memory, options.addresses.bssStart, emptyBss);
            assert.ok((await memory.readMemory(options.addresses.bssStart, emptyBss.length)).equals(emptyBss), "BSS clear verification failed");
        }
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
        resultBytes = await memory.readMemory(options.addresses.resultAddress, options.addresses.resultLength);
    } catch (error) {
        transactionError = error;
    }

    if (memory && (halted || haltRequested || modified)) {
        try {
            if (modified && sramSnapshot && savedRegisters) {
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
        } catch (error) {
            try {
                await resetToObserver({ memory, observerImage: options.observerImage, observerSha256: options.observerSha256,
                    expectedUid: options.expectedUid, expectedDeviceId, expectedClockHz, timeoutMs: 5000,
                    pollIntervalMs, observerTimeoutMs });
                cleanup = "reset-to-pinned-flash-observer";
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
    }
    if (transactionError && cleanupError) throw new AggregateError([transactionError, cleanupError], `SRAM agent failed; cleanup: ${cleanup}`);
    if (transactionError) throw transactionError;
    if (cleanupError) throw cleanupError;
    assert.ok(resultBytes, "Agent result was not captured");
    return Object.freeze({
        agentSha256: sha256(options.image),
        observerSha256: options.observerSha256.toLowerCase(),
        target: Object.freeze({ deviceId: expectedDeviceId, uid: options.expectedUid.toLowerCase(), systemClockHz: expectedClockHz }),
        swd: Object.freeze({ halfPeriodUs: expectedHalfPeriodUs }),
        upload,
        result: resultBytes,
        cleanup
    });
}