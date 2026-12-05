// @ts-check
"use strict";

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
    assertApprovedFlashSnapshot,
    assertFlashSnapshotRestored,
    assertSuccessfulAgentResult,
    buildAgentRequest,
    crc32,
    createBufferedSramMemory,
    embedAuthorizedPayload,
    parseAgentResult,
    parseAgentSymbols,
    sha256,
    validateFlashAuthorization
} from "../src/f103-flash-agent.js";

const image = Buffer.from([1, 2, 3, 4]);

test("preflight, buffered execution, and postflight each release exclusive SWD ownership", async () => {
    let owner = null;
    const transitions = [];
    const phaseMemory = phase => ({
        async open() {
            assert.equal(owner, null, "SWD_BEGIN denied with an active lease");
            owner = phase;
            transitions.push(`acquire ${phase}`);
        },
        async close() {
            assert.equal(owner, phase);
            owner = null;
            transitions.push(`release ${phase}`);
        }
    });
    const preflight = phaseMemory("preflight");
    const execution = createBufferedSramMemory(phaseMemory("execution"));
    const postflight = phaseMemory("postflight");
    await preflight.open();
    await preflight.close();
    await execution.open({});
    await execution.close();
    await assert.rejects(execution.open({}), /Cannot reopen/);
    await postflight.open();
    await postflight.close();
    assert.deepEqual(transitions, ["acquire preflight", "release preflight", "acquire execution",
        "release execution", "acquire postflight", "release postflight"]);
});

const testPolicy = Object.freeze({
    expectedUid: "00112233445566778899aabb",
    imageSha256: createHash("sha256").update(image).digest("hex"),
    flashBase: 0x08000000,
    imageBytes: image.length,
    pageBytes: 4,
    pageCount: 2,
    payloadBytes: 8,
    paddingOffset: 4,
    paddingValue: 0xa55a,
    mailboxBytes: 512,
    completionMagic: 0x4652414d,
    abiVersion: 1
});

function validOptions(overrides = {}) {
    return { serial: "0123456789abcdef", expectedUid: testPolicy.expectedUid, image,
        expectedImageSha256: testPolicy.imageSha256, spanStart: testPolicy.flashBase,
        spanLength: image.length, mode: "rewrite", confirmWrite: true, ...overrides };
}

test("validates exact image, UID, and span authorization before allowing a flash job", () => {
    const authorized = validateFlashAuthorization(validOptions(), testPolicy);
    assert.equal(authorized.operation, 3);
    assert.equal(authorized.flashAddress, testPolicy.flashBase);
    assert.equal(authorized.imageLength, image.length);
    assert.equal(authorized.imageSha256, testPolicy.imageSha256);
});

test("rejects a changed UID, digest, span, or unconfirmed write", () => {
    for (const options of [
        validOptions({ expectedUid: "ffeeddccbbaa998877665544" }),
        validOptions({ expectedImageSha256: "0".repeat(64) }),
        validOptions({ spanStart: testPolicy.flashBase + 1024 }),
        validOptions({ spanLength: image.length - 1 }),
        validOptions({ confirmWrite: false })
    ]) assert.throws(() => validateFlashAuthorization(options, testPolicy));
});

test("prepares an exact image payload in the reserved agent binary tail", () => {
    const payload = Buffer.alloc(6956, 0x3c);
    const template = Buffer.alloc(7168, 0);
    const combined = embedAuthorizedPayload(template, payload, 0);
    assert.deepEqual(combined.subarray(0, payload.length), payload);
    assert.ok(combined.subarray(payload.length).every(byte => byte === 0xff));
    assert.notEqual(sha256(combined), sha256(template));
});

test("encodes the bounded mailbox request and parses result metrics", () => {
    const authorization = validateFlashAuthorization(validOptions({ mode: "padding-cycle" }), testPolicy);
    const request = buildAgentRequest(authorization);
    assert.equal(request.length, 512);
    assert.equal(request.readUInt32LE(0), 0);
    assert.equal(request.readUInt32LE(24), 2);
    assert.equal(request.readUInt32LE(28), testPolicy.flashBase);
    assert.equal(request.readUInt32LE(32), image.length);
    assert.equal(request.readUInt32LE(36), crc32(image));
    assert.equal(request.readUInt32LE(52), testPolicy.paddingOffset);
    assert.equal(request.readUInt32LE(56), testPolicy.paddingValue);
    assert.equal(crc32(Buffer.from("123456789")), 0xcbf43926);

    const result = Buffer.alloc(512);
    [0x4652414d, 1, 512, 1, 2, 0, 3, testPolicy.flashBase, image.length, crc32(image),
        0, 0, 0, 0, 0, 7, 3478, 42, crc32(image), crc32(image), 0, 1, 0]
        .forEach((value, index) => result.writeUInt32LE(value, index * 4));
    assert.equal(parseAgentResult(result).pagesErased, 7);
    assert.equal(parseAgentResult(result).halfwordsProgrammed, 3478);
});

test("accepts only a locked, CRC-verified mailbox with exact operation counts", () => {
    const expectedCrc32 = 0xcbf43926;
    const common = { completionMagic: 0x4652414d, abiVersion: 1, mailboxBytes: 512, state: 2, status: 0,
        flashAddress: 0x08000000, imageLength: 6956, expectedCrc32, sourceCrc32: expectedCrc32,
        readbackCrc32: expectedCrc32, flashLocked: 1 };
    assertSuccessfulAgentResult({ ...common, operation: 1, pagesErased: 0, halfwordsProgrammed: 0 }, "skip");
    assertSuccessfulAgentResult({ ...common, operation: 2, pagesErased: 2, halfwordsProgrammed: 1 }, "padding-cycle");
    assertSuccessfulAgentResult({ ...common, operation: 3, pagesErased: 7, halfwordsProgrammed: 3478 }, "rewrite");
    assert.throws(() => assertSuccessfulAgentResult({ ...common, operation: 1,
        pagesErased: 0, halfwordsProgrammed: 1 }, "skip"), /must not program/);
    assert.throws(() => assertSuccessfulAgentResult({ ...common, operation: 3,
        pagesErased: 6, halfwordsProgrammed: 1 }, "rewrite"), /operation count/);
    assert.throws(() => assertSuccessfulAgentResult({ ...common, operation: 3,
        pagesErased: 7, halfwordsProgrammed: 1, sourceCrc32: 0 }, "rewrite"), /payload CRC/);
});

test("requires an exact installed image and verifies every page and preserved tail", () => {
    const before = Buffer.from([1, 2, 3, 4, 0xff, 0xff, 0xff, 0xff]);
    const snapshot = assertApprovedFlashSnapshot(image, before, testPolicy);
    assert.equal(snapshot.pageBytes, 8);
    assert.equal(snapshot.sha256, sha256(before));
    assert.equal(assertFlashSnapshotRestored(before, Buffer.from(before)), sha256(before));
    assert.throws(() => assertApprovedFlashSnapshot(image, Buffer.from([0, 2, 3, 4, 0xff, 0xff, 0xff, 0xff]), testPolicy));
    assert.throws(() => assertApprovedFlashSnapshot(image, Buffer.from([1, 2, 3, 4, 0xff, 0, 0xff, 0xff]), testPolicy));
    assert.throws(() => assertFlashSnapshotRestored(before, Buffer.alloc(8)));
});

test("resolves the expected linker symbols", () => {
    const symbol = parseAgentSymbols("20000400 R _agent_vector_start\n20000970 R _agent_flash_payload_start\n");
    assert.equal(symbol("vector_start"), 0x20000400);
    assert.equal(symbol("flash_payload_start"), 0x20000970);
    assert.throws(() => symbol("entry"), /Missing flash-agent linker symbol/);
});

test("buffers only contiguous SRAM writes and records verified-batch upload counts", async () => {
    const written = [];
    const baseMemory = {
        probe: {},
        open: async () => {},
        close: async () => {},
        write32Block: async (address, data, options) => {
            assert.deepEqual(options, { verify: false });
            written.push({ address, data: Buffer.from(data) });
            return { bytes: data.length, words: data.length / 4, batches: 3, batched: true };
        },
        write32: async () => assert.fail("Contiguous SRAM writes should be block-buffered"),
        read32: async () => 0,
        readMemory: async () => Buffer.alloc(0)
    };
    const memory = createBufferedSramMemory(baseMemory);
    await memory.write32(0x20000400, 0x11223344);
    await memory.write32(0x20000404, 0x55667788);
    assert.equal(written.length, 0);
    await memory.readMemory(0x20000400, 8);
    assert.equal(written.length, 1);
    assert.equal(written[0].address, 0x20000400);
    assert.deepEqual(written[0].data, Buffer.from([0x44, 0x33, 0x22, 0x11, 0x88, 0x77, 0x66, 0x55]));
    assert.deepEqual(memory.writeStats(), { blocks: 1, batches: 3, bytes: 8, fallbackWords: 0 });
    await memory.close();
    await memory.close();
});