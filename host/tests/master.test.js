// @ts-check
"use strict";

import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { CortexProbe, ProbeError } from "../src/index.js";
import { ReplayBackend } from "../src/replay.js";
import { captureVcd } from "../src/vcd.js";
import { validateBoardPolicy, validateTargetDescriptor } from "../src/targets.js";
import { readFileSync } from "node:fs";
import { crc32, Decoder, encode } from "../src/wire.js";

/** @typedef {import('../src/wire.js').Packet} Packet */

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

test("target metadata remains offline and board policies deny target operations", () => {
    const target = JSON.parse(readFileSync(new URL("../targets/stm32f103c8t6.json", import.meta.url), "utf8"));
    const policy = JSON.parse(readFileSync(new URL("../targets/blue-pill-rp2350a.json", import.meta.url), "utf8"));
    assert.equal(validateTargetDescriptor(target).silicon.architecture, "armv7-m");
    assert.equal(validateBoardPolicy(policy).targetId, target.id);
    assert.throws(() => validateBoardPolicy({ ...policy, allowedOperations: ["read"] }), /unsafe/);
    assert.throws(() => validateBoardPolicy({ ...policy, electrical: { ...policy.electrical, isolationAvailable: true } }), /unsafe/);
    assert.throws(() => validateTargetDescriptor({ ...target, memory: [...target.memory, target.memory[0]] }), /memory/);
    assert.throws(() => validateTargetDescriptor({ ...target, memory: [{ ...target.memory[0], start: 0xffffffff }] }), /memory/);
    const copy = validateTargetDescriptor(target);
    copy.memory[0].size = 1;
    assert.equal(target.memory[0].size, 65536);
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
    const second = probe.system.echo(Buffer.from([0, 255]));
    await Promise.resolve();
    const [requestOne, requestTwo] = channel.requests;
    assert.notEqual(requestOne.id, requestTwo.id);
    const event = once(probe, "event");
    channel.send({ version: 1, flags: 4, command: 0x00f0, id: 0, payload: Buffer.from([2, 1, 0, 0, 0, 1, 0, 0, 0]) });
    channel.send({ ...requestTwo, flags: 1 });
    channel.send({ ...requestOne, flags: 1 });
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