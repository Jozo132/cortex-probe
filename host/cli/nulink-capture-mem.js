import { writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { CortexProbe } from "../src/index.js";
import { withNuLinkN76e003 } from "../src/debug/nulink.js";
import { decodeNuLinkCapture } from "../src/debug/nulink-capture.js";

const args = process.argv.slice(2);
const extendedEntry = args[0] === "--extended-entry";
if (extendedEntry) args.shift();
const [output, serial] = args;
if (!output || args.length > 2) {
    throw new Error("Usage: node host/cli/nulink-capture.js [--extended-entry] <report.json> [probe-serial]");
}

const probe = await CortexProbe.connect({ serial });
const usb = [], logic = [];
let current;
try {
    const fixture = await probe.system.getFixture();
    if (fixture.protocol !== "nuvoton-icp") throw new Error("Expected an active Nuvoton fixture");
    const pins = { rst: fixture.resetPin, dat: fixture.dataPin, clk: fixture.clockPin };
    if (!Object.values(pins).every(pin => Number.isInteger(pin) && pin >= 0 && pin < 18) ||
        new Set(Object.values(pins)).size !== 3) throw new Error("Invalid Nuvoton fixture pins");
    const mask = Object.values(pins).reduce((bits, pin) => bits | 1 << pin, 0);
    await probe.safety.observe(15000);
    if (extendedEntry && (await probe.capture.limits()).capacityWords < 32768) {
        throw new Error("Extended entry capture requires a probe built with PROBE_CAPTURE_WORDS=32768");
    }

    async function readCapture() {
        if (!current) return;
        try {
            let status = await probe.capture.status();
            for (let attempt = 0; attempt < 160 && status.state === "running"; attempt++) {
                await delay(10);
                status = await probe.capture.status();
            }
            const samples = [];
            if (status.state === "done") {
                for (let offset = 0; offset < status.count; offset += 64) {
                    if (offset > 0 && offset % 8192 === 0) await probe.safety.keepalive();
                    const block = await probe.capture.readPacked(offset, Math.min(64, status.count - offset));
                    for (let index = 0; index < block.length; index += 4) samples.push(block.readUInt32LE(index));
                }
            }
            const decoded = decodeNuLinkCapture(samples, { pins, sampleHz: status.sampleHz,
                trigger: current.trigger, gapUs: current.gapUs });
            logic.push({ ...current, status: { ...status, armedUs: status.armedUs.toString() }, samples, ...decoded });
        } finally {
            current = undefined;
            await probe.capture.cancel();
        }
    }

    try {
        await withNuLinkN76e003(async target => {
            await target.halt();
            await target.readMemory("CODE", 0x0000, 1);
            await target.readMemory("CODE", 0x0003, 2);
            await target.writeRegister("pc" in target ? "acc" : "acc", 0x11);
            await target.readMemory("IDATA", 0x90, 1);
            await target.readMemory("XDATA", 0x10, 1);
            await target.writeMemory("XDATA", 0x10, Buffer.of(0xa5));
            await target.writeMemory("IDATA", 0x90, Buffer.of(0xa5));
            await target.readRegisters();
        }, {
            trace(event) { usb.push(event); },
            async beforeReport({ opcode, payload }) {
                await readCapture();
                if (![0xe2, 0xd1, 0xd2, 0xd3, 0xd8, 0xb0, 0xb7, 0xbc, 0xc0, 0xc1].includes(opcode)) return;
                await probe.safety.keepalive();
                const trigger = { pin: pins.clk, edge: "rising" };
                const reset = opcode === 0xe2 ? payload.readUInt32LE(4) : null;
                const mode = opcode === 0xe2 ? payload.readUInt32LE(8) : null;
                const slowControl = opcode === 0xe2 && (mode !== 0 || (reset !== 3 && reset !== 6));
                const longWindow = extendedEntry && reset === 5 && mode === 0;
                const capacity = (await probe.capture.limits()).capacityWords;
                const hz = longWindow ? 4000000 : slowControl ? 250000 : 10000000;
                const count = capacity;
                await probe.capture.start({ hz, count, mask, width: 32, mode: 1, pin: trigger.pin });
                current = { requestIndex: usb.length, payload: payload.toString("hex"), trigger,
                    gapUs: slowControl ? 250 : 5.5 };
            },
        });
    } finally {
        await readCapture();
        await writeFile(output, JSON.stringify({ fixture, usb, logic }));
    }
} finally {
    try { await probe.safety.release(); }
    finally { await probe.close(); }
}
