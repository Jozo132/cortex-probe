import { readFileSync, writeFileSync } from "node:fs";
import { crc32 } from "../src/wire.js";
import { encodeDevices } from "../src/module-devices.js";
import { parseMacroV3 } from "../src/macro-v3.js";

const [elfPath, outputPath, baseArg, manifestPath] = process.argv.slice(2);
if (process.argv.length !== 6) throw new Error("Usage: pack-macro-v3.mjs ELF OUTPUT LOAD_ADDRESS MANIFEST.json");
const base = Number(baseArg), elf = readFileSync(elfPath), schema = JSON.parse(readFileSync(manifestPath, "utf8"));
if (!Number.isInteger(base) || base < 0x20000000 || base + 98304 > 0x20080000 || base % 32 ||
    elf.length < 52 || elf.readUInt32LE(0) !== 0x464c457f || elf[4] !== 1 || elf[5] !== 1 ||
    elf.readUInt16LE(16) !== 2 || elf.readUInt16LE(18) !== 40) throw new Error("Invalid ABI 3 ARM ELF or load address");
const sectionOffset = elf.readUInt32LE(32), sectionSize = elf.readUInt16LE(46);
const sectionCount = elf.readUInt16LE(48), namesIndex = elf.readUInt16LE(50);
if (sectionSize < 40 || !sectionCount || namesIndex >= sectionCount || sectionOffset + sectionSize * sectionCount > elf.length)
    throw new Error("Invalid ELF section table");
const section = index => {
    const offset = sectionOffset + index * sectionSize;
    return { name: elf.readUInt32LE(offset), type: elf.readUInt32LE(offset + 4), flags: elf.readUInt32LE(offset + 8),
        address: elf.readUInt32LE(offset + 12), offset: elf.readUInt32LE(offset + 16), size: elf.readUInt32LE(offset + 20) };
};
const names = section(namesIndex);
if (names.offset + names.size > elf.length) throw new Error("Invalid ELF names");
const sections = new Map();
for (let index = 0; index < sectionCount; ++index) {
    const item = section(index);
    if ([4, 9].includes(item.type) && item.size) throw Error("Unresolved ELF relocations");
    if (!(item.flags & 2)) continue;
    if (item.name >= names.size) throw new Error("Invalid ELF section name");
    const start = names.offset + item.name, end = elf.indexOf(0, start);
    if (end < start || end >= names.offset + names.size) throw new Error("Invalid ELF section name");
    const name = elf.toString("ascii", start, end);
    if (!['.macro', '.data', '.bss'].includes(name) || sections.has(name) ||
        (item.type !== 8 && item.offset + item.size > elf.length)) throw new Error("Unsupported ELF allocation");
    sections.set(name, item);
}
const code = sections.get('.macro'), initialized = sections.get('.data'), zeroed = sections.get('.bss');
const entry = elf.readUInt32LE(24), dataBase = base + 81920;
if (!code || code.type !== 1 || code.address !== base || code.size < 2 || code.size > 65536 ||
    !(entry & 1) || entry - 1 < base || entry - 1 > base + code.size - 2 ||
    (initialized && (initialized.type !== 1 || initialized.address !== dataBase)) ||
    (zeroed && (zeroed.type !== 8 || zeroed.address < dataBase + (initialized?.size ?? 0))) ||
    (zeroed && zeroed.address + zeroed.size > dataBase + 16384) || (initialized && initialized.size > 16384)) {
    throw new Error("ELF does not fit the ABI 3 executable and data slots");
}
const module = schema.abi === 4;
if (module) {
    if (schema.capture !== "hil" || typeof (schema.stream ?? false) !== "boolean" || typeof (schema.edges ?? false) !== "boolean" || typeof (schema.tunnel ?? false) !== "boolean") throw Error("Invalid Module services");
    schema.maxSamples = schema.stackBytes;
}
const endpoints = schema.endpoints, parameters = schema.parameters ?? [], results = schema.results ?? [];
const capability = schema.capture === 'hil' ? 8 : schema.capture === 'timed' ? 4 : schema.capture === 'edges' ? 2 :
    schema.capture === undefined || schema.capture === 'samples' ? 1 : 0;
if (!Array.isArray(endpoints) || !Array.isArray(parameters) || !Array.isArray(results) ||
    !capability || (!module && !endpoints.length) || endpoints.length > (module ? 16 : capability === 2 ? 4 : 8) ||
    (capability === 4 && endpoints.length !== 2) || parameters.length > 8 || results.length > 8 ||
    !Number.isInteger(schema.version) || schema.version < 1 || schema.version > 0xffffffff ||
    !Number.isInteger(schema.maxSamples) || schema.maxSamples < 1 || schema.maxSamples > 4096) throw new Error("Invalid ABI 3 schema");
const devices = module ? encodeDevices(schema) : Buffer.alloc(0);
const header = Buffer.alloc(64 + devices.length + endpoints.length * 20 + (parameters.length + results.length) * 28);
const writeName = (name, offset) => {
    if (typeof name !== 'string' || !/^[a-zA-Z0-9_-]{1,15}$/.test(name)) throw new Error("Invalid ABI 3 name");
    header.write(name, offset, 'ascii');
};
header[55] = devices.length | Number(module && !!schema.tunnel) | (module && schema.edges ? 2 : 0) | (module && schema.stream ? 4 : 0);
header.write(module ? 'MOD4' : 'MAC3'); header.writeUInt16LE(module ? 4 : 3, 4); header.writeUInt16LE(capability, 6);
header.writeUInt32LE(base, 8); header.writeUInt32LE(schema.version, 12); writeName(schema.name, 16);
header.writeUInt32LE(code.size, 32); header.writeUInt32LE(entry - 1 - base, 36);
header.writeUInt32LE(initialized?.size ?? 0, 40);
header.writeUInt32LE(Math.max(initialized?.size ?? 0, zeroed ? zeroed.address + zeroed.size - dataBase : 0), 44);
header[52] = endpoints.length; header[53] = parameters.length; header[54] = results.length;
header.writeUInt32LE(schema.maxSamples, 56); header.writeUInt32LE(header.length, 60);
let offset = 64;
for (const [index, endpoint] of endpoints.entries()) {
    const name = capability === 8 ? endpoint?.name : endpoint;
    const type = capability === 8 ? (endpoint?.direction === 'input' ? 1 : endpoint?.direction === 'output' ? 4 : 0) :
        capability === 4 ? (index ? 4 : 2) : capability;
    if (!type) throw new Error("Invalid ABI 3 endpoint direction");
    writeName(name, offset); header.writeUInt32LE(type, offset + 16); offset += 20;
}
for (const field of [...parameters, ...results]) {
    writeName(field.name, offset);
    const signed = field.type === 'i32';
    if ((!signed && field.type !== 'u32') || !Number.isInteger(field.min) || !Number.isInteger(field.max) ||
        field.min < (signed ? -0x80000000 : 0) || field.max > (signed ? 0x7fffffff : 0xffffffff) || field.min > field.max)
        throw new Error("Invalid ABI 3 field");
    header.writeUInt32LE(signed ? 2 : 1, offset + 16);
    header.writeUInt32LE(field.min >>> 0, offset + 20); header.writeUInt32LE(field.max >>> 0, offset + 24);
    offset += 28;
}
header.set(devices, offset);
const payload = Buffer.concat([elf.subarray(code.offset, code.offset + code.size),
    initialized ? elf.subarray(initialized.offset, initialized.offset + initialized.size) : Buffer.alloc(0)]);
header.writeUInt32LE(crc32(payload), 48);
const output = Buffer.concat([header, payload]);
parseMacroV3(output);
writeFileSync(outputPath, output);