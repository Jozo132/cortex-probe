// @ts-check
"use strict";

import { Buffer } from "buffer";
import { decodeDevices } from "./module-devices.js";
import { crc32 } from "./wire.js";

/** @typedef {{name: string, type: 'u32'|'i32', min: number, max: number}} MacroV3Field */
const validName = /^[a-zA-Z0-9_-]{1,15}$/;

/** @param {Buffer} data @param {number} offset */
function nameAt(data, offset) {
    const bytes = data.subarray(offset, offset + 16);
    const end = bytes.indexOf(0);
    if (end < 1 || bytes.subarray(end).some(byte => byte !== 0)) throw new Error("Invalid ABI 3 name padding");
    const name = bytes.subarray(0, end).toString("latin1");
    if (!validName.test(name)) throw new Error("Invalid ABI 3 name");
    return name;
}

/** @param {Uint8Array} input */
export function parseMacroV3(input) {
    const data = Buffer.from(input);
    const module = data.toString("latin1", 0, 4) === "MOD4";
    if (data.length < 64 || (!module && data.toString("latin1", 0, 4) !== "MAC3") ||
        data.readUInt16LE(4) !== (module ? 4 : 3) || (module && data.readUInt16LE(6) !== 8) ||
        ![1, 2, 4, 8].includes(data.readUInt16LE(6)) || !data.readUInt32LE(12) || (data[55] & 15) > (module ? 7 : 0) || (data[55] >> 4) > (module ? 4 : 0)) throw new Error("Invalid ABI 3 header");
    const capability = data.readUInt16LE(6);
    const codeBytes = data.readUInt32LE(32), entry = data.readUInt32LE(36), initialBytes = data.readUInt32LE(40);
    const dataBytes = data.readUInt32LE(44), endpointCount = data[52], parameterCount = data[53], resultCount = data[54];
    const maxSamples = data.readUInt32LE(56), headerBytes = data.readUInt32LE(60);
    if ((!module && !endpointCount) || endpointCount > (module ? 16 : capability === 2 ? 4 : 8) || (capability === 4 && endpointCount !== 2) ||
        parameterCount > 8 || resultCount > 8 ||
        headerBytes !== 64 + (data[55] & 240) + endpointCount * 20 + (parameterCount + resultCount) * 28 || headerBytes > data.length ||
        codeBytes < 2 || codeBytes > 65536 || entry % 2 || entry > codeBytes - 2 || initialBytes > dataBytes ||
        dataBytes > 16384 || !maxSamples || maxSamples > 4096) throw new Error("Invalid ABI 3 bounds");
    if (data.length !== headerBytes && (data.length !== headerBytes + codeBytes + initialBytes ||
        crc32(data.subarray(headerBytes)) !== data.readUInt32LE(48))) throw new Error("Invalid ABI 3 payload");
    let offset = 64;
    const endpoints = [];
    const endpointDirections = [];
    for (let index = 0; index < endpointCount; ++index, offset += 20) {
        const name = nameAt(data, offset);
        const type = capability === 4 ? (index ? 4 : 2) : capability;
        const actual = data.readUInt32LE(offset + 16);
        if ((capability === 8 ? actual !== 1 && actual !== 4 : actual !== type) || endpoints.includes(name))
            throw new Error("Invalid ABI 3 endpoint");
        endpoints.push(name);
        if (capability === 8) endpointDirections.push(actual === 1 ? "input" : "output");
    }
    if (!module && capability === 8 && (!endpointDirections.includes("input") || !endpointDirections.includes("output")))
        throw new Error("HIL requires both input and output endpoints");
    const inputs = endpointDirections.filter(d => d === "input").length;
    if ((data[55] & 2) && (!inputs || inputs > 4)) throw Error("PIO capture requires 1–4 input ports");
    if ((data[55] & 4) && ((data[55] >> 4) || endpointCount !== inputs + 2 ||
        (inputs && !(data[55] & 2)))) throw Error("Stream requires two outputs and timestamped inputs");
    const fields = (/** @type {number} */ count) => {
        /** @type {MacroV3Field[]} */
        const values = [];
        for (let index = 0; index < count; ++index, offset += 28) {
            const name = nameAt(data, offset), type = data.readUInt32LE(offset + 16);
            if ((type !== 1 && type !== 2) || values.some(field => field.name === name)) throw new Error("Invalid ABI 3 field");
            const min = type === 1 ? data.readUInt32LE(offset + 20) : data.readInt32LE(offset + 20);
            const max = type === 1 ? data.readUInt32LE(offset + 24) : data.readInt32LE(offset + 24);
            if (min > max) throw new Error("Invalid ABI 3 field range");
            values.push({ name, type: type === 1 ? "u32" : "i32", min, max });
        }
        return values;
    };
    const parameters = fields(parameterCount), results = fields(resultCount);
    const devices = decodeDevices(data,offset,data[55] >> 4,endpoints,endpointDirections);
    return { name: nameAt(data, 16), version: data.readUInt32LE(12), loadAddress: data.readUInt32LE(8), capability,
        codeBytes, initialBytes, dataBytes, maxSamples, ...(module ? { abi: 4, devices, stream: !!(data[55] & 4), tunnel: !!(data[55] & 1), edges: !!(data[55] & 2), stackBytes: maxSamples } : {}), endpoints, ...(capability === 8 ? { endpointDirections } : {}), parameters, results,
        manifestCrc: crc32(data.subarray(0, headerBytes)) };
}