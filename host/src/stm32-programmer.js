// @ts-check
"use strict";

import { setTimeout as delay } from "node:timers/promises";

const FLASH_STATUS = 0x4002200c;
const FLASH_STATUS_BUSY = 1;
const FLASH_STATUS_ERRORS = 0x14;
const PROGRAM_TIMEOUT_MS = 50;
const ERASE_TIMEOUT_MS = 250;
const POLL_INTERVAL_MS = 1;
const PROGRAM_PROGRESS_INTERVAL = 512;

/** @typedef {{phase:"program"|"erase",outcome:"complete"|"timeout"|"error",polls:number,durationMs:number,timeoutMs:number,flashSr:number|null}} FlashPhaseEvent */

/** @param {any} StLinkProbe @param {import('./swd.js').SwdMemory} memory @param {Uint8Array} image
 * @param {(event: {stage:string,message:string,percent:number}) => void} onProgress
 * @param {{flashStatusPolling?:boolean,onFlashPhase?:(event:FlashPhaseEvent)=>void}} [options] */
export function createStm32Programmer(StLinkProbe, memory, image, onProgress, options = {}) {
    const pollFlashStatus = options.flashStatusPolling ?? process.env.CORTEX_PROBE_STM32_FLASH_POLL === "1";
    let programmedHalfwords = 0;
    let programPolls = 0;
    let programDurationMs = 0;

    /** @param {"program"|"erase"} phase @param {number} timeoutMs */
    async function waitForFlash(phase, timeoutMs) {
        const startedAt = performance.now();
        const deadline = startedAt + timeoutMs;
        let polls = 0;
        /** @type {number|null} */
        let flashSr = null;
        /** @type {"complete"|"timeout"|"error"} */
        let outcome = "error";
        let failed = false;
        /** @type {unknown} */
        let failure;

        try {
            for (;;) {
                polls++;
                flashSr = await memory.read32(FLASH_STATUS);
                const errors = flashSr & FLASH_STATUS_ERRORS;
                if (errors) throw new Error(`STM32 flash ${phase} failed with FLASH_SR error flags 0x${errors.toString(16)}`);
                if (!(flashSr & FLASH_STATUS_BUSY)) {
                    outcome = "complete";
                    break;
                }

                const remaining = deadline - performance.now();
                if (remaining <= 0) {
                    outcome = "timeout";
                    throw new Error(`STM32 flash ${phase} timed out after ${timeoutMs} ms`);
                }
                await delay(Math.min(POLL_INTERVAL_MS, remaining));
            }
        } catch (error) {
            failed = true;
            failure = error;
        }

        const durationMs = performance.now() - startedAt;
        const event = { phase, outcome, polls, durationMs, timeoutMs, flashSr };
        options.onFlashPhase?.(event);
        if (phase === "program" && outcome === "complete") {
            programmedHalfwords++;
            programPolls += polls;
            programDurationMs += durationMs;
            if (programmedHalfwords % PROGRAM_PROGRESS_INTERVAL === 0) {
                onProgress({ stage: "flash-status", message: `FLASH_SR program: ${programmedHalfwords} halfwords, ${programPolls} polls, ${programDurationMs.toFixed(2)} ms total`, percent: 0 });
            }
        } else {
            onProgress({ stage: "flash-status", message: `FLASH_SR ${phase} ${outcome}: ${polls} poll(s) in ${durationMs.toFixed(2)} ms`, percent: 0 });
        }
        if (failed) throw failure;
    }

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
            if (address === 0x40022010 && value === 0x42) {
                if (pollFlashStatus) await waitForFlash("erase", ERASE_TIMEOUT_MS);
                else await delay(100);
            }
        }
        /** @param {Uint8Array} bytes */
        async out(bytes) {
            if (this.pendingHalfword !== null) {
                if (bytes.length !== 2) throw new Error("Expected a single flash halfword");
                const address = this.pendingHalfword;
                this.pendingHalfword = null;
                await memory.write16(address, bytes[0] | bytes[1] << 8);
                if (pollFlashStatus) await waitForFlash("program", PROGRAM_TIMEOUT_MS);
                else await delay(2);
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