// @ts-check
"use strict";

import assert from "node:assert/strict";
import { createHash } from "node:crypto";

export const F103_FLASH_AGENT_AUTHORIZATION = Object.freeze({
    expectedUid: "1f0037000831343039303142",
    imageSha256: "9f6693551c9402a870e25bb608e7eb7c26ee9b3343057d23c924d1ed8dd75375",
    flashBase: 0x08000000,
    deviceId: 0x20036410,
    imageBytes: 6956,
    pageBytes: 1024,
    pageCount: 7,
    payloadBytes: 7168,
    paddingOffset: 6952,
    paddingValue: 0xa55a,
    mailboxBytes: 512,
    completionMagic: 0x4652414d,
    abiVersion: 1
});

const OPERATIONS = Object.freeze({ skip: 1, "padding-cycle": 2, rewrite: 3 });

/** @param {Uint8Array} bytes */
export function sha256(bytes) {
    return createHash("sha256").update(bytes).digest("hex");
}

/** @param {Uint8Array} bytes */
export function crc32(bytes) {
    let crc = 0xffffffff;
    for (const byte of bytes) {
        crc ^= byte;
        for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
    return (crc ^ 0xffffffff) >>> 0;
}

/** @param {string} output */
export function parseAgentSymbols(output) {
    const symbols = new Map();
    for (const line of output.split("\n")) {
        const match = line.match(/^([0-9a-f]+)\s+\w\s+(_agent_[\w]+)$/i);
        if (match) symbols.set(match[2], Number.parseInt(match[1], 16));
    }
    return name => {
        const key = `_agent_${name}`;
        assert.ok(symbols.has(key), `Missing flash-agent linker symbol ${key}`);
        return symbols.get(key);
    };
}

/** @param {{serial:string, expectedUid:string, image:Buffer, expectedImageSha256:string, spanStart:number, spanLength:number, mode:string, confirmWrite?:boolean}} options
 * @param {typeof F103_FLASH_AGENT_AUTHORIZATION} [policy]
 */
export function validateFlashAuthorization(options, policy = F103_FLASH_AGENT_AUTHORIZATION) {
    assert.match(options.serial, /^[0-9a-f]{16}$/i, "Select one explicit 16-hex-digit probe serial");
    assert.equal(options.expectedUid.toLowerCase(), policy.expectedUid, "Target UID is not the fixed flash-agent authorization");
    assert.ok(Buffer.isBuffer(options.image), "Target image must be a Buffer");
    assert.equal(options.image.length, policy.imageBytes, "Target image length is outside the authorized span");
    assert.equal(options.expectedImageSha256.toLowerCase(), policy.imageSha256,
        "Expected image digest differs from the fixed flash-agent authorization");
    assert.equal(sha256(options.image), policy.imageSha256, "Target image SHA-256 differs from the fixed authorization");
    assert.equal(options.spanStart, policy.flashBase, "Flash span must start at the authorized application base");
    assert.equal(options.spanLength, policy.imageBytes, "Flash span must exactly match the authorized image length");
    assert.ok(Object.hasOwn(OPERATIONS, options.mode), "Select skip, padding-cycle, or rewrite");
    if (options.mode !== "skip") assert.ok(options.confirmWrite, "Pass --confirm-write to authorize flash erase/program operations");
    return Object.freeze({
        serial: options.serial,
        expectedUid: policy.expectedUid,
        image: options.image,
        imageSha256: policy.imageSha256,
        flashAddress: policy.flashBase,
        imageLength: policy.imageBytes,
        mode: options.mode,
        operation: OPERATIONS[options.mode],
        paddingOffset: options.mode === "padding-cycle" ? policy.paddingOffset : 0,
        paddingValue: options.mode === "padding-cycle" ? policy.paddingValue : 0
    });
}

/** @param {Buffer} template @param {Buffer} image @param {number} payloadOffset */
export function embedAuthorizedPayload(template, image, payloadOffset) {
    const policy = F103_FLASH_AGENT_AUTHORIZATION;
    assert.equal(image.length, policy.imageBytes, "Payload length differs from the authorized image span");
    assert.ok(Number.isInteger(payloadOffset) && payloadOffset >= 0 &&
        payloadOffset + policy.payloadBytes === template.length, "Payload section must occupy the binary tail");
    assert.ok(template.subarray(payloadOffset, payloadOffset + policy.payloadBytes).every(byte => byte === 0),
        "Flash-agent template payload section is not the expected zero placeholder");
    const combined = Buffer.from(template);
    combined.fill(0xff, payloadOffset, payloadOffset + policy.payloadBytes);
    image.copy(combined, payloadOffset);
    return combined;
}

/** @param {ReturnType<typeof validateFlashAuthorization>} authorization */
export function buildAgentRequest(authorization) {
    const request = Buffer.alloc(F103_FLASH_AGENT_AUTHORIZATION.mailboxBytes);
    request.writeUInt32LE(F103_FLASH_AGENT_AUTHORIZATION.abiVersion, 4);
    request.writeUInt32LE(F103_FLASH_AGENT_AUTHORIZATION.mailboxBytes, 8);
    request.writeUInt32LE(1, 12);
    request.writeUInt32LE(authorization.operation, 24);
    request.writeUInt32LE(authorization.flashAddress, 28);
    request.writeUInt32LE(authorization.imageLength, 32);
    request.writeUInt32LE(crc32(authorization.image), 36);
    Buffer.from(authorization.expectedUid, "hex").copy(request, 40);
    request.writeUInt32LE(authorization.paddingOffset, 52);
    request.writeUInt32LE(authorization.paddingValue, 56);
    return request;
}

/** @param {Buffer} result */
export function parseAgentResult(result) {
    assert.equal(result.length, F103_FLASH_AGENT_AUTHORIZATION.mailboxBytes, "Invalid flash-agent mailbox size");
    const words = Array.from({ length: result.length / 4 }, (_, index) => result.readUInt32LE(index * 4));
    return Object.freeze({
        completionMagic: words[0], abiVersion: words[1], mailboxBytes: words[2], sequence: words[3],
        state: words[4], status: words[5], operation: words[6], flashAddress: words[7], imageLength: words[8],
        expectedCrc32: words[9], pagesErased: words[15], halfwordsProgrammed: words[16],
        flashPollReads: words[17], sourceCrc32: words[18], readbackCrc32: words[19],
        finalFlashStatus: words[20], flashLocked: words[21], preservedTailCrc32: words[22]
    });
}

/** @param {ReturnType<typeof parseAgentResult>} result @param {string} mode */
export function assertSuccessfulAgentResult(result, mode) {
    assert.ok(Object.hasOwn(OPERATIONS, mode), "Unknown flash-agent operation");
    assert.equal(result.completionMagic, F103_FLASH_AGENT_AUTHORIZATION.completionMagic);
    assert.equal(result.abiVersion, F103_FLASH_AGENT_AUTHORIZATION.abiVersion);
    assert.equal(result.mailboxBytes, F103_FLASH_AGENT_AUTHORIZATION.mailboxBytes);
    assert.equal(result.operation, OPERATIONS[mode]);
    assert.equal(result.flashAddress, F103_FLASH_AGENT_AUTHORIZATION.flashBase);
    assert.equal(result.imageLength, F103_FLASH_AGENT_AUTHORIZATION.imageBytes);
    assert.equal(result.state, 2, "Flash agent did not complete successfully");
    assert.equal(result.status, 0, `Flash agent returned status ${result.status}`);
    assert.equal(result.flashLocked, 1, "Flash controller was not locked on return");
    assert.equal(result.sourceCrc32, result.expectedCrc32, "Agent payload CRC does not match the authorized image");
    assert.equal(result.readbackCrc32, result.expectedCrc32, "Agent flash readback CRC does not match the authorized image");
    const expectedErases = mode === "skip" ? 0 : mode === "padding-cycle" ? 2 : 7;
    assert.equal(result.pagesErased, expectedErases, "Flash operation count differs from the selected bounded job");
    if (mode === "skip") assert.equal(result.halfwordsProgrammed, 0, "Identity skip must not program flash halfwords");
    else assert.ok(result.halfwordsProgrammed > 0, "Mutation job did not program any halfwords");
}

/** @param {Buffer} image @param {Buffer} snapshot @param {typeof F103_FLASH_AGENT_AUTHORIZATION} [policy] */
export function assertApprovedFlashSnapshot(image, snapshot, policy = F103_FLASH_AGENT_AUTHORIZATION) {
    const pageBytes = policy.pageBytes * policy.pageCount;
    assert.equal(snapshot.length, pageBytes, "Flash snapshot must cover exactly the authorized seven pages");
    assert.ok(snapshot.subarray(0, image.length).equals(image), "Installed observer bytes differ from the authorized image");
    assert.ok(snapshot.subarray(image.length).every(byte => byte === 0xff),
        "Authorized page padding must be erased before a flash job");
    return Object.freeze({ pageBytes, sha256: sha256(snapshot) });
}

/** @param {Buffer} before @param {Buffer} after */
export function assertFlashSnapshotRestored(before, after) {
    assert.ok(before.equals(after), "Independent full-page flash readback differs from the preflight snapshot");
    return sha256(after);
}

/** @param {any} memory */
export function createBufferedSramMemory(memory) {
    let startAddress = 0;
    /** @type {number[]} */
    let pendingWords = [];
    let closed = false;
    const stats = { blocks: 0, batches: 0, bytes: 0, fallbackWords: 0 };

    async function flush() {
        if (!pendingWords.length) return;
        const data = Buffer.alloc(pendingWords.length * 4);
        pendingWords.forEach((value, index) => data.writeUInt32LE(value, index * 4));
        if (typeof memory.write32Block === "function") {
            const result = await memory.write32Block(startAddress, data, { verify: false });
            stats.blocks++;
            stats.bytes += result.bytes;
            if (result.batched) stats.batches += result.batches;
            else stats.fallbackWords += result.words;
        } else {
            for (const [index, value] of pendingWords.entries()) {
                await memory.write32(startAddress + index * 4, value);
                stats.fallbackWords++;
            }
        }
        pendingWords = [];
    }

    return Object.freeze({
        probe: memory.probe,
        get clockHz() { return memory.clockHz; },
        get clockReductions() { return memory.clockReductions; },
        flushWrites: flush,
        open: async options => {
            if (closed) throw new Error("Cannot reopen a closed buffered SRAM session");
            return memory.open(options);
        },
        close: async () => {
            if (closed) return;
            closed = true;
            try {
                await flush();
            } finally {
                await memory.close();
            }
        },
        read32: async address => {
            await flush();
            return memory.read32(address);
        },
        readMemory: async (address, length) => {
            await flush();
            return memory.readMemory(address, length);
        },
        write32: async (address, value) => {
            if (address >= 0x20000000 && address < 0x20005000 && address % 4 === 0) {
                if (pendingWords.length && address !== startAddress + pendingWords.length * 4) await flush();
                if (!pendingWords.length) startAddress = address;
                pendingWords.push(value >>> 0);
                return;
            }
            await flush();
            return memory.write32(address, value);
        },
        writeStats: () => Object.freeze({ ...stats })
    });
}