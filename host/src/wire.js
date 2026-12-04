// @ts-check
"use strict";

import { Buffer } from "buffer";

export const MAX_PAYLOAD = 1024;
const MAX_RAW = MAX_PAYLOAD + 16;
const MAX_ENCODED = MAX_RAW + Math.floor(MAX_RAW / 254) + 1;

/** @param {Uint8Array} data */
export function crc32(data) {
    let crc = 0xffffffff;
    for (const byte of data) {
        crc ^= byte;
        for (let bit = 0; bit < 8; bit++) {
            crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
        }
    }
    return (~crc) >>> 0;
}

/** @typedef {{version: number, flags: number, command: number, id: number, payload: Buffer}} Packet */

/** @param {Omit<Packet, "payload"> & {payload: Uint8Array}} packet */
export function encode({ version, flags, command, id, payload }) {
    if (payload.length > MAX_PAYLOAD) throw new RangeError("Payload exceeds 1024 bytes");
    const raw = Buffer.alloc(payload.length + 16);
    raw.writeUInt8(version, 0);
    raw.writeUInt8(flags, 1);
    raw.writeUInt16LE(command, 2);
    raw.writeUInt32LE(id, 4);
    raw.writeUInt32LE(payload.length, 8);
    raw.set(payload, 12);
    raw.writeUInt32LE(crc32(raw.subarray(0, -4)), raw.length - 4);
    const frame = Buffer.alloc(MAX_ENCODED + 1);
    let marker = 0, offset = 1, code = 1;
    for (const byte of raw) {
        if (byte) {
            frame[offset++] = byte;
            code++;
        }
        if (!byte || code === 255) {
            frame[marker] = code;
            marker = offset++;
            code = 1;
        }
    }
    frame[marker] = code;
    return frame.subarray(0, offset + 1);
}

export class Decoder {
    #buffer = Buffer.alloc(MAX_ENCODED);
    #length = 0;
    #discard = false;

    /** @param {Uint8Array} chunk @param {(packet: Packet) => void} receive @param {() => void} [invalid] */
    feed(chunk, receive, invalid = () => {}) {
        for (const byte of chunk) {
            if (byte) {
                if (!this.#discard && this.#length < this.#buffer.length) {
                    this.#buffer[this.#length++] = byte;
                } else {
                    this.#discard = true;
                }
                continue;
            }
            const length = this.#length;
            const discard = this.#discard;
            this.#length = 0;
            this.#discard = false;
            if (!length) continue;
            const packet = discard ? null : this.#decode(length);
            if (packet) receive(packet);
            else invalid();
        }
    }

    /** @param {number} length @returns {Packet | null} */
    #decode(length) {
        const raw = Buffer.alloc(MAX_RAW);
        let offset = 0, used = 0;
        while (offset < length) {
            const code = this.#buffer[offset++];
            const count = code - 1;
            if (!code || count > length - offset || count > raw.length - used) return null;
            this.#buffer.copy(raw, used, offset, offset + count);
            offset += count;
            used += count;
            if (code !== 255 && offset < length) {
                if (used === raw.length) return null;
                raw[used++] = 0;
            }
        }
        if (used < 16 || raw.readUInt32LE(8) !== used - 16 ||
            raw.readUInt32LE(used - 4) !== crc32(raw.subarray(0, used - 4))) return null;
        return { version: raw[0], flags: raw[1], command: raw.readUInt16LE(2),
            id: raw.readUInt32LE(4), payload: raw.subarray(12, used - 4) };
    }
}