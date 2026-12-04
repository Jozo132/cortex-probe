// @ts-check
"use strict";

import { setTimeout as delay } from "node:timers/promises";

/** @param {any} StLinkProbe @param {import('./swd.js').SwdMemory} memory @param {Uint8Array} image
 * @param {(event: {stage:string,message:string,percent:number}) => void} onProgress */
export function createStm32Programmer(StLinkProbe, memory, image, onProgress) {
    return new class extends StLinkProbe {
        constructor() {
            super({ device: null, onProgress });
            this.serialNumber = "cortex-probe";
            this.pendingHalfword = null;
        }

        /** @param {number} address */
        async read32(address) { return memory.read32(address); }
        /** @param {number} address @param {number} length */
        async readMemory(address, length) { return memory.readMemory(address, length); }
        /** @param {number} address @param {number} value */
        async write32(address, value) {
            const allowed = (address === 0xe000edf0 && [0xa05f0001, 0xa05f0003].includes(value)) ||
                (address === 0xe000edfc && value === 0) || (address === 0xe000ed0c && value === 0x05fa0004) ||
                (address === 0x40022004 && [0x45670123, 0xcdef89ab].includes(value)) ||
                (address === 0x4002200c && value === 0x34) ||
                (address === 0x40022010 && [1, 2, 0x42, 0x80].includes(value)) ||
                (address === 0x40022014 && value >= 0x08000000 && value < 0x08000000 + image.length && value % 1024 === 0);
            if (!allowed) throw new Error("STM32 programmer refused an unexpected control write");
            await memory.write32(address, value);
            if (address === 0x40022010 && value === 0x42) await delay(100);
        }
        /** @param {Uint8Array} bytes */
        async out(bytes) {
            if (this.pendingHalfword !== null) {
                if (bytes.length !== 2) throw new Error("Expected a single flash halfword");
                const address = this.pendingHalfword;
                this.pendingHalfword = null;
                await memory.write16(address, bytes[0] | bytes[1] << 8);
                await delay(2);
                return;
            }
            const packet = Buffer.from(bytes);
            if (packet.length !== 16 || packet[0] !== 0xf2 || packet[1] !== 0x48 || packet.readUInt16LE(6) !== 2) {
                throw new Error("Unexpected ST-Link operation in flash algorithm");
            }
            const address = packet.readUInt32LE(2);
            if (address < 0x08000000 || address >= 0x08000000 + image.length || address % 2) {
                throw new Error("Flash write is outside the requested image");
            }
            this.pendingHalfword = address;
        }
        async memoryStatus() {
            if (this.pendingHalfword !== null) throw new Error("Incomplete flash halfword write");
        }
    }();
}