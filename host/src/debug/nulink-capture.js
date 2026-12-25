// Split measured clock activity into bursts without assigning wire opcodes.
export function decodeNuLinkCapture(samples, { pins, sampleHz, trigger, gapUs = 5.5 }) {
    if (!Number.isFinite(sampleHz) || sampleHz <= 0 ||
        !Number.isFinite(gapUs) || gapUs <= 0 ||
        ![pins.clk, pins.dat, pins.rst].every(pin => Number.isInteger(pin) && pin >= 0 && pin < 32) ||
        new Set([pins.clk, pins.dat, pins.rst]).size !== 3 ||
        !samples.every(value => Number.isInteger(value) && value >= 0 && value <= 0xffffffff)) {
        throw new RangeError("Invalid Nu-Link sample capture");
    }

    const level = (sample, pin) => (sample >>> pin) & 1;
    const gapSamples = sampleHz * gapUs / 1e6;
    const edges = { rising: [], falling: [] };
    const resetEdges = [];
    if (samples.length && trigger?.pin === pins.clk &&
        trigger.edge === (level(samples[0], pins.clk) ? "rising" : "falling")) {
        edges[trigger.edge].push(0);
    }
    for (let index = 1; index < samples.length; index++) {
        const change = samples[index] ^ samples[index - 1];
        if (level(change, pins.clk)) {
            edges[level(samples[index], pins.clk) ? "rising" : "falling"].push(index);
        }
        if (level(change, pins.rst)) resetEdges.push({ sample: index, level: level(samples[index], pins.rst) });
    }
    const bursts = {};
    for (const [edge, indices] of Object.entries(edges)) {
        const frames = [];
        let frame;
        for (const index of indices) {
            if (!frame || index - frame.lastSample > gapSamples) {
                frame = { firstSample: index, lastSample: index, bits: "" };
                frames.push(frame);
            }
            frame.bits += level(samples[index], pins.dat);
            frame.lastSample = index;
        }
        bursts[edge] = frames;
    }
    const runControl = bursts.rising.map(({ bits }) => decodeRunControl(bits));
    return { bursts, resetEdges, runControl };
}

const PREFIX = "11111111111111111111111111110001";
const CONTROL_BODY = {
    "000110011": "halt",
    "010110011": "step",
    "001010011": "resume",
};

export function decodeRunControl(bits) {
    if (!bits.startsWith(PREFIX)) return null;
    const selector = bits.slice(32, 41);
    const body = bits.slice(41);
    if (selector === "010010101" && Object.hasOwn(CONTROL_BODY, body)) {
        return { operation: CONTROL_BODY[body] };
    }
    if (selector === "011100001" && body === "0000111") return { operation: "state", state: "halted" };
    if (selector === "011100001" && body === "0000011") return { operation: "state", state: "running" };
    if (selector === "010100001" && body.length === 22 && body.endsWith("000011")) {
        const pc = Number.parseInt([...body.slice(0, 16)].reverse().join(""), 2);
        return { operation: "stopped-pc", pc };
    }
    if (bits.length === 94 && bits.slice(32, 40) === "01111010" && bits[40] === "1") {
        const lsb = text => Number.parseInt([...text].reverse().join(""), 2);
        return { operation: "breakpoint-set", slot: lsb(bits.slice(41, 45)) + 1, address: lsb(bits.slice(45, 61)) };
    }
    if (bits.length === 59 && bits.slice(32, 40) === "01011010" && /^[01]+11$/.test(bits.slice(40))) {
        return { operation: "breakpoint-clear-all" };
    }
    return null;
}
