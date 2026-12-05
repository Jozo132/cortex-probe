import assert from "node:assert/strict";
import { createHash } from "node:crypto";

const bitsAt = (buffer, index) => (buffer[index >> 3] >> (index & 7)) & 1;

function quotedAssignment(text, expression, name) {
    const matches = [...text.matchAll(expression)];
    assert.equal(matches.length, 1, `Missing or ambiguous BSDL ${name}`);
    return [...matches[0][1].matchAll(/"([^"\r\n]*)"/g)].map(match => match[1]).join("");
}

export function parseProfileBsdl(bytes, profile, observedId) {
    assert.ok(bytes.length > 0 && bytes.length <= 1024 * 1024, "Invalid BSDL size");
    const source = bytes.toString("utf8").replace(/--[^\r\n]*/g, "");
    const packageName = profile.jtag.package;
    assert.match(packageName, /^[a-z0-9_]+$/i);
    const entities = [...source.matchAll(/\bentity\s+([a-z][a-z0-9_]*)\s+is\b/gi)];
    assert.equal(entities.length, 1, "Expected one BSDL entity");
    const entity = entities[0][1];
    const attribute = name => new RegExp(`\\battribute\\s+${name}\\s+of\\s+${entity}\\s*:\\s*entity\\s+is\\s+([^;]+);`, "gi");
    const pinMap = quotedAssignment(source, new RegExp(`\\bconstant\\s+${packageName}\\s*:\\s*PIN_MAP_STRING\\s*:=\\s*([^;]+);`, "gi"), packageName);
    const pins = new Map();
    for (const [, name, pin] of pinMap.matchAll(/\b(P[AB]\d+)\s*:\s*(\d+)\b/gi)) {
        const key = name.toUpperCase();
        assert.ok(!pins.has(key), `Ambiguous package mapping for ${key}`);
        pins.set(key, Number(pin));
    }
    const boundaryLength = integerAssignment(source, attribute("BOUNDARY_LENGTH"), "BOUNDARY_LENGTH");
    assert.ok(Number.isInteger(boundaryLength) && boundaryLength > 0 && boundaryLength <= 4096);
    const boundary = profile.jtag.tdoFirst.find(tap => tap.name === "boundary");
    assert.equal(integerAssignment(source, attribute("INSTRUCTION_LENGTH"), "INSTRUCTION_LENGTH"), boundary.irBits,
        "BSDL instruction length differs from the Profile A boundary TAP");
    const id = quotedAssignment(source, attribute("IDCODE_REGISTER"), "IDCODE_REGISTER").replace(/\s/g, "").toUpperCase();
    assert.match(id, /^[01X]{32}$/);
    const idCode = Number.parseInt(id.replaceAll("X", "0"), 2);
    const idMask = Number.parseInt(id.replace(/[01]/g, "1").replaceAll("X", "0"), 2);
    const profileMask = Number(boundary.idMask);
    assert.equal((idMask & profileMask) >>> 0, profileMask, "BSDL ID omits documented STM32 identity bits");
    assert.equal((idCode & profileMask) >>> 0, Number(boundary.idCode), "BSDL ID is not a Profile A medium-density device");
    if (observedId !== undefined) {
        assert.equal(((observedId ^ idCode) & idMask) >>> 0, 0, "BSDL ID does not match the observed boundary TAP");
    }
    const opcodeTable = quotedAssignment(source, attribute("INSTRUCTION_OPCODE"), "INSTRUCTION_OPCODE");
    const opcodes = [...opcodeTable.matchAll(/([\w/]+)\s*\(\s*([01]+)\s*\)/g)];
    const samples = opcodes.filter(([, name]) => /^SAMPLE(?:[/_]PRELOAD)?$/i.test(name));
    const bypass = opcodes.filter(([, name]) => /^BYPASS$/i.test(name));
    const sample = samples[0];
    assert.ok(samples.length === 1 && sample[2].length === boundary.irBits && bypass.length === 1 &&
        bypass[0][2] === "1".repeat(boundary.irBits),
        "Expected a SAMPLE instruction and all-ones BYPASS in the BSDL");
    const sampleOpcode = Number.parseInt(sample[2], 2);
    assert.ok(sampleOpcode !== 0 && sampleOpcode !== (1 << boundary.irBits) - 1 &&
        !opcodes.some(([, name, bits]) => !/^(?:SAMPLE(?:[/_]PRELOAD)?|PRELOAD)$/i.test(name) && bits === sample[2]),
        "SAMPLE opcode is unsafe or ambiguous");
    const register = quotedAssignment(source, attribute("BOUNDARY_REGISTER"), "BOUNDARY_REGISTER");
    const cells = [...register.matchAll(/\b(\d+)\s*\(\s*\w+\s*,\s*([^,()]+?)\s*,\s*(\w+)\s*,[^()]*\)/gi)];
    assert.equal(cells.length, boundaryLength, "BSDL boundary length does not match cell table");
    const indices = cells.map(([, index]) => Number(index));
    assert.ok(indices.every(index => index < boundaryLength) && new Set(indices).size === boundaryLength,
        "BSDL boundary cell indices are ambiguous or out of range");
    const channels = Array.from({ length: 16 }, (_, index) => {
        const channel = `D${index}`;
        const { target } = profile.pins[channel];
        const input = cells.filter(([, , pin, kind]) => pin.toUpperCase() === target && kind.toLowerCase() === "input");
        const packagePin = pins.get(target);
        assert.ok(packagePin >= 1 && packagePin <= 48 && input.length === 1, `Missing or ambiguous ${channel} ${target} input`);
        const cell = Number(input[0][1]);
        assert.ok(cell < boundaryLength, `Invalid boundary cell for ${target}`);
        return { channel, target, packagePin, cell };
    });
    assert.equal(new Set(channels.map(channel => channel.cell)).size, 16, "BSDL input cells overlap");
    assert.equal(new Set(channels.map(channel => channel.packagePin)).size, 16, "BSDL package pins overlap");
    return { sha256: createHash("sha256").update(bytes).digest("hex"), entity, packageName, boundaryLength,
        irBits: boundary.irBits, sampleOpcode, idCode, idMask, channels };
}

function integerAssignment(source, expression, name) {
    const matches = [...source.matchAll(expression)];
    assert.equal(matches.length, 1, `Missing or ambiguous BSDL ${name}`);
    const value = matches[0][1].trim();
    assert.match(value, /^\d+$/, `Invalid BSDL ${name}`);
    return Number(value);
}

export function walkingPatterns() {
    return [0, 1, ...Array.from({ length: 16 }, (_, bit) => 1 << bit),
        ...Array.from({ length: 16 }, (_, bit) => 0xffff ^ (1 << bit))];
}

export function checkBoundaryVector(capture, channels, expected, bypassBits = 1) {
    const levels = channels.map((channel, index) => {
        const bit = channel.cell + bypassBits;
        assert.ok(bit < 8 * capture.length, `Capture does not contain ${channel.target}`);
        return { ...channel, expected: expected === undefined ? null : (expected >> index) & 1,
            observed: bitsAt(capture, bit) };
    });
    return { levels, firstDifference: levels.find(level => level.expected !== null && level.expected !== level.observed) ?? null };
}