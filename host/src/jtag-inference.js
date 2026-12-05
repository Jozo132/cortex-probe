import assert from "node:assert/strict";
import { sha256 } from "./jtag-discovery.js";

export function planFixture(channels, seed, count = 24) {
    assert.ok(channels.length > 0 && channels.length <= 64 && new Set(channels).size === channels.length);
    assert.ok(Number.isInteger(count) && count >= 16 && count <= 128);
    assert.ok(Number.isInteger(seed) && seed > 0 && seed <= 0xffffffff);
    let state = seed;
    const random = () => {
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        return state >>> 0;
    };
    const order = [...channels];
    for (let index = order.length - 1; index > 0; index--) {
        const other = random() % (index + 1);
        [order[index], order[other]] = [order[other], order[index]];
    }
    const levels = Array.from({ length: count }, (_, frame) => Object.fromEntries(order.map((channel, index) =>
        [channel, frame < 2 ? frame : frame < 8 ? (index >>> (frame - 2)) & 1 : random() & 1])));
    return { seed, order, levels };
}

export function inferFixture(capture) {
    const { schemaVersion, channels, scanBits, leadingBypassBits = 0, trailingBypassBits = 0, training, validation, transitions } = capture;
    assert.equal(schemaVersion, 1);
    assert.ok(channels.length > 0 && channels.length <= 64 && new Set(channels).size === channels.length);
    assert.ok(Number.isInteger(scanBits) && scanBits > 0 && scanBits <= 4096);
    assert.ok([leadingBypassBits, trailingBypassBits].every(count => Number.isInteger(count) && count >= 0));
    assert.ok(leadingBypassBits + trailingBypassBits < scanBits);
    assert.ok(typeof capture.levelSource === "string" && capture.levelSource.trim(), "Independently observed level source required");
    const indices = Array.from({ length: scanBits - leadingBypassBits - trailingBypassBits }, (_, index) => index + leadingBypassBits);
    for (const phase of [training, validation]) {
        assert.ok(Number.isInteger(phase.seed) && phase.seed > 0 && phase.seed <= 0xffffffff);
        assert.deepEqual([...phase.order].sort(), [...channels].sort());
        assert.ok(phase.frames.length >= 2 && phase.frames.length <= 128);
    }
    assert.notEqual(training.seed, validation.seed, "Validation must use a different seed");
    if (channels.length > 1) assert.notDeepEqual(training.order, validation.order, "Validation must use a different line order");
    const readFrames = frames => frames.map(frame => {
        assert.match(frame.captureHex, /^[0-9a-f]+$/i);
        const bytes = Buffer.from(frame.captureHex, "hex");
        assert.equal(frame.captureHex.length, 2 * Math.ceil(scanBits / 8));
        assert.equal(sha256(bytes), frame.sha256, "Capture SHA-256 mismatch");
        for (const [channel, level] of Object.entries(frame.levels)) {
            assert.ok(channels.includes(channel) && [0, 1, null].includes(level), "Invalid fixture observation");
        }
        return { ...frame, bytes };
    });
    const train = readFrames(training.frames), validate = readFrames(validation.frames);
    const toggles = (frames, channel) => [0, 1].every(level => frames.some(frame => frame.levels[channel] === level));
    const matches = (frames, channel, index) => frames.every(frame => {
        const level = frame.levels[channel];
        return level == null || ((frame.bytes[index >> 3] >>> (index & 7)) & 1) === level;
    });
    const transitionHashes = {};
    const mappings = channels.map(channel => {
        const transition = readFrames(transitions?.[channel] ?? []);
        transitionHashes[channel] = transition.map(frame => frame.sha256);
        const trained = toggles(train, channel);
        const validated = toggles(validate, channel) && transition.map(frame => frame.levels[channel]).join(",") === "0,1,0";
        const candidates = trained ? indices.filter(index => matches(train, channel, index)) : [];
        const confirmed = validated ? candidates.filter(index => matches(validate, channel, index) && matches(transition, channel, index)) : [];
        const status = !trained || !validated ? "unobserved" : !confirmed.length ? "unresolved" :
            confirmed.length !== 1 || capture.chainStatus !== "enumerated" ? "ambiguous" : "inferred";
        return { channel, status, candidates, confirmed, scanBit: status === "inferred" ? confirmed[0] : null, packagePin: null };
    });
    const collisions = new Set(mappings.flatMap(mapping => mapping.confirmed.filter(index =>
        mappings.some(other => other !== mapping && other.confirmed.includes(index)))));
    for (const mapping of mappings) {
        if (mapping.status === "inferred" && collisions.has(mapping.scanBit)) {
            mapping.status = "ambiguous";
            mapping.scanBit = null;
        }
    }
    return { schemaVersion: 1, kind: "jtag-blind-pin-map", scanBits, leadingBypassBits, trailingBypassBits,
        chainStatus: capture.chainStatus, levelSource: capture.levelSource,
        training: { seed: training.seed, order: training.order, hashes: train.map(frame => frame.sha256) },
        validation: { seed: validation.seed, order: validation.order, hashes: validate.map(frame => frame.sha256), transitionHashes }, mappings };
}

export function scoreFixture(frozen, reference) {
    assert.equal(frozen.schemaVersion, 1);
    assert.equal(frozen.kind, "jtag-blind-pin-map");
    assert.equal(reference.schemaVersion, 1);
    assert.ok(typeof reference.source === "string" && reference.source.trim());
    const results = frozen.mappings.map(mapping => {
        const expected = reference.channels[mapping.channel];
        const status = mapping.status === "ambiguous" ? "ambiguous" :
            mapping.status !== "inferred" || expected?.scanBit == null ? "unobserved" :
            mapping.scanBit === expected.scanBit ? "correct" : "incorrect";
        return { channel: mapping.channel, status, observedScanBit: mapping.scanBit,
            expectedScanBit: expected?.scanBit ?? null, referencePackagePin: expected?.packagePin ?? null,
            candidateScanBits: mapping.confirmed };
    });
    const counts = Object.fromEntries(["correct", "incorrect", "ambiguous", "unobserved"].map(status =>
        [status, results.filter(result => result.status === status).length]));
    return { schemaVersion: 1, reference: reference.source, counts, results };
}

export function attachFixture(runtime, frozen, runtimeSha256, mapSha256) {
    assert.equal(runtime.schemaVersion, 1);
    assert.equal(runtime.kind, "jtag-runtime-profile");
    assert.equal(frozen.schemaVersion, 1);
    assert.equal(frozen.kind, "jtag-blind-pin-map");
    assert.equal(frozen.runtimeProfileSha256, runtimeSha256, "Fixture evidence belongs to a different runtime profile");
    assert.equal(runtime.chain.status, "enumerated");
    assert.equal(frozen.chainStatus, runtime.chain.status);
    assert.ok(runtime.sample?.data.measuredBits !== null && runtime.sample?.data.measuredBits !== undefined,
        "A measured SAMPLE path is required");
    assert.equal(frozen.scanBits, runtime.sample.data.measuredBits);
    assert.equal(frozen.leadingBypassBits, runtime.sample.leadingBypassBits);
    assert.equal(frozen.trailingBypassBits, runtime.sample.bypassBits - runtime.sample.leadingBypassBits);
    return { ...runtime, mappings: frozen.mappings, mappingEvidence: { runtimeSha256, mapSha256,
        captureInputSha256: frozen.inputSha256, levelSource: frozen.levelSource, training: frozen.training, validation: frozen.validation } };
}