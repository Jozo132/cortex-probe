import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { crc32 } from "../src/wire.js";

const [elf, output, baseArg, name, versionArg, endpoint, samplesArg, outputEndpoint] = process.argv.slice(2);
if (process.argv.length !== 9 && process.argv.length !== 10) {
    throw new Error("Usage: pack-macro.mjs ELF OUTPUT LOAD_ADDRESS NAME VERSION INPUT MAX_EVENTS [OUTPUT_ENDPOINT]");
}
const base = Number(baseArg), version = Number(versionArg), samples = Number(samplesArg);
if (!Number.isInteger(base) || base < 0x20000000 || base > 0x20081000 || base % 32 ||
    !Number.isInteger(version) || version < 1 || version > 0xffffffff ||
    !Number.isInteger(samples) || samples < 1 || samples > 4096 ||
    ![name, endpoint, ...(outputEndpoint === undefined ? [] : [outputEndpoint])].every(value => /^[a-zA-Z0-9_-]{1,15}$/.test(value)) ||
    outputEndpoint === endpoint) {
    throw new Error("Invalid module manifest");
}
const binary = readFileSync(elf);
if (binary.length < 52 || binary.readUInt32LE(0) !== 0x464c457f || binary[4] !== 1 || binary[5] !== 1 ||
    binary.readUInt16LE(16) !== 2 || binary.readUInt16LE(18) !== 40) {
    throw new Error("Expected a linked little-endian ARM ELF32 executable");
}
const entry = binary.readUInt32LE(24);
const sections = execFileSync("arm-none-eabi-objdump", ["-h", elf], { encoding: "utf8" });
const section = /^\s*\d+\s+\.macro\s+([\da-f]+)\s+([\da-f]+)\s+([\da-f]+)\s+([\da-f]+)/mi.exec(sections);
if (!section) throw new Error("Missing .macro section");
const [length, address, load, offset] = section.slice(1).map(value => Number.parseInt(value, 16));
if (length < 2 || length > 4096 || address !== base || load !== base || offset + length > binary.length ||
    entry % 2 !== 1 || entry < base || entry - 1 > base + length - 2 ||
    sections.split("\n").filter(line => /\bALLOC\b/.test(line)).length !== 1) {
    throw new Error("ELF does not fit the requested macro slot");
}
const image = binary.subarray(offset, offset + length);
const header = Buffer.alloc(outputEndpoint ? 80 : 64);
header.write("MAC1");
header.writeUInt16LE(outputEndpoint ? 2 : 1, 4);
header.writeUInt16LE(outputEndpoint ? 3 : 1, 6);
header.writeUInt32LE(base, 8);
header.writeUInt32LE(version, 12);
header.write(name, 16);
header.write(endpoint, 32);
header.writeUInt32LE(length, 48);
header.writeUInt32LE(entry - 1 - base, 52);
header.writeUInt32LE(samples, 56);
header.writeUInt32LE(crc32(image), 60);
if (outputEndpoint) header.write(outputEndpoint, 64);
writeFileSync(output, Buffer.concat([header, image]));