import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { CortexProbe, listProbes } from "../src/index.js";
import { withBekenRom } from "../src/debug/beken.js";

export async function bekenCommand(values, path, sweep) {
    const devices = (await listProbes(values)).filter(d =>
        d.serial.toLowerCase() === values.serial.toLowerCase() && d.master && d.tunnel);
    if (devices.length !== 1) throw new Error("Expected one matching Master and Tunnel pair");
    const probe = await CortexProbe.connect({ path: devices[0].master });
    try {
        const result = await withBekenRom(probe, devices[0].tunnel, Number(values.cen), async (rom, identity) => {
            if (sweep) {
                const policy = await probe.system.getFixture();
                const inputs = policy.pinout.pads.flatMap((pad, pin) => pad && pin !== Number(values.cen) ? [pin] : []);
                const mask = inputs.reduce((bits, pin) => bits | (1 << pin), 0);
                const sample = () => probe.gpio.sampleInputs(mask);
                return { ...identity, inputs, sweep: await rom.sweepInputs(sample) };
            }
            if (!path) {
                const pins = [];
                for (let i = 0; i < 29; i++) pins.push(await rom.register(0x802800 + i * 4));
                return { ...identity, bootGpio: pins, uart1: await rom.register(0x802100), uart2: await rom.register(0x802200) };
            }
            const image = Buffer.alloc(identity.flashBytes);
            for (let offset = 0; offset < image.length; offset += 4096) {
                (await rom.readPage(offset)).copy(image, offset);
            }
            const file = await open(path, "wx", 0o600);
            try {
                await file.writeFile(image);
                await file.sync();
            } finally { await file.close(); }
            return { ...identity, path, sha256: createHash("sha256").update(image).digest("hex") };
        });
        console.log(JSON.stringify(result, null, 2));
    } finally { await probe.close(); }
}
