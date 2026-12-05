import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { checkBoundaryVector, parseProfileBsdl, walkingPatterns } from "../src/jtag-boundary.js";

const profile = JSON.parse(await readFile(new URL("../targets/blue-pill-rp2350a.json", import.meta.url), "utf8"));
const targetPins = Array.from({ length: 16 }, (_, index) => profile.pins[`D${index}`].target);

function syntheticBsdl({ packageName = "LQFP48", id = "XXXX0110010000010000000001000001",
    duplicate = "", length = 17, opcodes = "SAMPLE (00001), PRELOAD (00001), EXTEST (00000), BYPASS (11111)" } = {}) {
    const map = targetPins.map((pin, index) => `${pin}:${index + 2}`).join(", ");
    const cells = targetPins.map((pin, index) => `${index}(BC_4, ${pin}, input, X)`).join(", ");
    return Buffer.from(`entity TEST_ONLY is
constant ${packageName} : PIN_MAP_STRING := "${map}${duplicate}";
attribute INSTRUCTION_LENGTH of TEST_ONLY : entity is 5;
attribute IDCODE_REGISTER of TEST_ONLY : entity is "${id}";
attribute INSTRUCTION_OPCODE of TEST_ONLY : entity is "${opcodes}";
attribute BOUNDARY_LENGTH of TEST_ONLY : entity is ${length};
attribute BOUNDARY_REGISTER of TEST_ONLY : entity is "${cells}, " & "16(BC_1, *, control, 1)";
end TEST_ONLY;`);
}

test("validates synthetic Profile A package, opcode, ID and complete cell table", () => {
    const input = syntheticBsdl();
    const model = parseProfileBsdl(input, profile, 0x16410041);
    assert.equal(model.entity, "TEST_ONLY");
    assert.equal(model.sha256, createHash("sha256").update(input).digest("hex"));
    assert.deepEqual([model.irBits, model.sampleOpcode, model.boundaryLength], [5, 1, 17]);
    assert.deepEqual(model.channels.map(({ target }) => target), targetPins);
});

test("rejects wrong package, incompatible ID, ambiguous pin, bad length and unsafe SAMPLE", () => {
    assert.throws(() => parseProfileBsdl(syntheticBsdl({ packageName: "LQFP64" }), profile), /LQFP48/);
    assert.throws(() => parseProfileBsdl(syntheticBsdl({ id: "00000110010000010000000001000001" }), profile, 0x16410041), /observed/);
    assert.throws(() => parseProfileBsdl(syntheticBsdl({ id: "XXXX0110010000100000000001000001" }), profile), /medium-density/);
    assert.throws(() => parseProfileBsdl(syntheticBsdl({ duplicate: ", PA0:21" }), profile), /Ambiguous.*PA0/);
    assert.throws(() => parseProfileBsdl(syntheticBsdl({ length: 18 }), profile), /length does not match/);
    assert.throws(() => parseProfileBsdl(syntheticBsdl({ opcodes: "SAMPLE (00001), EXTEST (00001), BYPASS (11111)" }), profile), /unsafe/);
});

test("aligns full walking vectors after one Cortex-M3 BYPASS bit and identifies a wrong map", () => {
    const { channels } = parseProfileBsdl(syntheticBsdl(), profile);
    const capture = Buffer.alloc(3);
    for (const pattern of walkingPatterns()) {
        capture.writeUIntLE(pattern << 1, 0, 3);
        assert.equal(checkBoundaryVector(capture, channels, pattern).firstDifference, null);
    }
    capture.writeUIntLE(2, 0, 3);
    const wrongMap = channels.map((channel, index) => index < 2 ? { ...channel, cell: 1 - index } : channel);
    assert.deepEqual(checkBoundaryVector(capture, wrongMap, 1).firstDifference,
        { channel: "D0", target: "PA0", packagePin: 2, cell: 1, expected: 1, observed: 0 });
});