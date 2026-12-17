import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { crc32 } from "node:zlib";
import { SerialPort } from "serialport";
import { CortexProbe, listProbes } from "../src/index.js";

const [serial, file, option, seedArg, ...extra] = process.argv.slice(2);
if (!serial || !file || extra.length || (option && !["--load-only", "--installed", "--sweep"].includes(option)) ||
    (seedArg !== undefined && (option !== "--sweep" || !/^[0-9a-f]{1,8}$/i.test(seedArg) || !parseInt(seedArg, 16)))) {
    throw new Error("Usage: node host/cli/esp01-monitor-qualify.mjs PROBE_SERIAL MONITOR.bin [--load-only|--installed|--sweep [HEX_SEED]]");
}
const image = await readFile(file);
const entry = image.readUInt32LE(4);
const segments = [];
let offset = 8, checksum = 0xef;
assert.equal(image[0], 0xe9);
assert.ok(image[1] > 0 && image[1] <= 8);
for (let i = 0; i < image[1]; ++i) {
    const address = image.readUInt32LE(offset);
    const size = image.readUInt32LE(offset + 4);
    offset += 8;
    const end = address + size;
    assert.ok(size && size % 4 === 0 && offset + size < image.length);
    assert.ok((address >= 0x40100000 && end <= 0x40107c00) ||
              (address >= 0x3ffe8000 && end <= 0x3fff8000));
    const bytes = image.subarray(offset, offset + size);
    for (const byte of bytes) checksum ^= byte;
    segments.push({ address, bytes });
    offset += size;
}
assert.ok(segments.some(({address, bytes}) => address >= 0x40100000 && entry >= address && entry < address + bytes.length));
assert.equal(image[(offset | 15)], checksum);

const fixture = JSON.parse(await readFile(new URL("../../targets/esp8266-esp01/pinout.json", import.meta.url)));
const device = (await listProbes()).find(p => p.serial === serial);
assert.ok(device?.tunnel);
const probe = await CortexProbe.connect({ serial });
const port = new SerialPort({ path: device.tunnel, baudRate: fixture.bootCapture.baud, autoOpen: false });
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
function call(method, ...values) {
    return new Promise((resolve, reject) => port[method](...values, error => error ? reject(error) : resolve()));
}
let incoming = Buffer.alloc(0);
let serialError;
port.on("data", bytes => { incoming = Buffer.concat([incoming, bytes]).subarray(-16384); });
port.on("error", error => { serialError = error; });

async function until(predicate, description, ms = 750) {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
        if (serialError) throw serialError;
        const result = await predicate();
        if (result) return result;
        await wait(10);
    }
    throw new Error(`Timed out waiting for ${description}`);
}

function slip(bytes) {
    const result = [0xc0];
    for (const byte of bytes) {
        if (byte === 0xc0) result.push(0xdb, 0xdc);
        else if (byte === 0xdb) result.push(0xdb, 0xdd);
        else result.push(byte);
    }
    return Buffer.from([...result, 0xc0]);
}

function packet(opcode) {
    for (;;) {
        const first = incoming.indexOf(0xc0);
        const last = first < 0 ? -1 : incoming.indexOf(0xc0, first + 1);
        if (last < 0) return;
        const frame = [];
        for (let i = first + 1; i < last; ++i) {
            let byte = incoming[i];
            if (byte === 0xdb) byte = incoming[++i] === 0xdc ? 0xc0 : 0xdb;
            frame.push(byte);
        }
        incoming = incoming.subarray(last);
        if (frame.length >= 10 && frame[0] === 1 && frame[1] === opcode) return frame;
    }
}

function words(...values) {
    const data = Buffer.alloc(values.length * 4);
    values.forEach((value, i) => data.writeUInt32LE(value, 4 * i));
    return data;
}

async function rom(opcode, data, check = 0) {
    const header = Buffer.alloc(8);
    header[1] = opcode;
    header.writeUInt16LE(data.length, 2);
    header.writeUInt32LE(check, 4);
    await call("write", slip(Buffer.concat([header, data])));
    const reply = await until(() => packet(opcode), `ROM command 0x${opcode.toString(16)}`);
    assert.deepEqual(reply.slice(-2), [0, 0], "ROM response status");
}

async function exchange(command, expected) {
    incoming = Buffer.alloc(0);
    await call("write", command + "\n");
    return until(() => expected.exec(incoming.toString("latin1")), command.slice(0, 36));
}

function loadCommand(hex) {
    return `L ${crc32(Buffer.from(hex, "hex")).toString(16).padStart(8, "0")} ${hex}`;
}

let leaveMonitorRunning = false;
try {
    await probe.system.setPinout(fixture.runtimePinout);
    await probe.system.setPinoutRoutes(fixture.runtimeRoutes);
    await probe.safety.observe(15000);
    await call("open");
    await call("set", { dtr: true });
    await wait(100);
    if (option === "--sweep") {
        for (const [pin, enable] of [[15, false], [14, true]]) {
            incoming = Buffer.alloc(0);
            await probe.gpio.resetEsp01({ enable });
            const banner = await until(() => /rst cause:(\d+), boot mode:\(3,\d+\)/.exec(incoming.toString("latin1")), `flash boot after GP${pin} pulse`);
            const pinState = await probe.gpio.status(pin);
            assert.equal(pinState.outputEnabled, false);
            assert.equal(pinState.level, true);
            console.log(`GP${pin} ${enable ? "EN" : "RST"}: flash boot, reset cause ${banner[1]}, released high`);
            await wait(250);
        }
    }
    if (option === "--installed") {
        await probe.gpio.resetEsp01();
        await call("update", { baudRate: 115200 });
        await wait(150);
    } else await loadMonitorFromRom();

    await exchange("I", /INFO 1 40107c00 00000000/);
    const params = "00000037 0000000c 00000000 00000000";
    if (option === "--load-only") {
        leaveMonitorRunning = true;
    } else await qualify(params);
} finally {
    try {
        if (port.isOpen && !leaveMonitorRunning) {
            await probe.gpio.resetEsp01();
            await call("update", { baudRate: 115200 });
            await wait(500);
            if (option === "--installed") {
                await exchange("I", /INFO 1 40107c00 00000000/);
                console.log("Monitor responded after the final reset with an empty slot");
            } else {
                incoming = Buffer.alloc(0);
                await call("write", "AT\r\n");
                await until(() => /(OK|INFO 1 401[0-9a-f]{5} 00000000)\r?\n/.test(incoming.toString("latin1")), "flash firmware after reset", 1200)
                    .catch(async () => { await exchange("I", /INFO 1 401[0-9a-f]{5} 00000000/); });
                console.log("Installed flash firmware responded after the final reset");
            }
        }
    } finally {
        try { if (port.isOpen) await call("close"); }
        finally { await probe.close(); }
    }
}

async function loadMonitorFromRom() {
    await probe.gpio.resetEsp01({ loader: true });
    await wait(200);
    console.log("ROM banner:", incoming.toString("latin1").match(/rst cause:[^\r\n]+/)?.[0]);
    await call("update", { baudRate: 115200 });
    await wait(100);
    incoming = Buffer.alloc(0);
    const sync = Buffer.concat([Buffer.from([7, 7, 0x12, 0x20]), Buffer.alloc(32, 0x55)]);
    for (let attempt = 0;; ++attempt) {
        try {
            await rom(0x08, sync);
            break;
        } catch (error) {
            if (attempt === 4) throw error;
        }
    }
    for (const { address, bytes } of segments) {
        const block = 512;
        await rom(0x05, words(bytes.length, Math.ceil(bytes.length / block), block, address));
        for (let i = 0; i < bytes.length; i += block) {
            const chunk = bytes.subarray(i, i + block);
            const check = chunk.reduce((a, b) => a ^ b, 0xef);
            await rom(0x07, Buffer.concat([words(chunk.length, i / block, 0, 0), chunk]), check);
        }
    }
    await rom(0x06, words(0, entry));
    await until(() => incoming.includes("ESP01-MON 1"), "monitor startup");
    console.log("ROM RAM load and monitor startup passed");

}

function hex32(value) { return (value >>> 0).toString(16).padStart(8, "0"); }

async function sweep(seed) {
    console.log(`Sweep seed ${hex32(seed)}`);
    let state = seed;
    function next() {
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        return state >>> 0;
    }
    const failures = [];
    async function lane(name, cases, execute) {
        let passed = 0;
        for (const [index, input] of cases.entries()) {
            try {
                await probe.safety.keepalive();
                await execute(input);
                ++passed;
            } catch (error) {
                failures.push(new Error(`${name} case ${index} ${JSON.stringify(input)}: ${error.message}`));
            }
        }
        console.log(`${name}: ${passed}/${cases.length}`);
    }

    async function request(op, a, b) {
        const [, hex] = await exchange(`F ${op} ${hex32(a)} ${hex32(b)}`, /SWEEP ([0-9a-f]{8})/);
        return parseInt(hex, 16);
    }

    async function capture(pin, operation) {
        await probe.capture.start({ hz: 1000000, count: 4096, mask: 1 << pin, mode: 2, pin });
        try {
            const result = await operation();
            const info = await until(async () => {
                const status = await probe.capture.status();
                return status.state !== "running" ? status : null;
            }, "captured edge");
            assert.equal(info.state, "done");
            const levels = [];
            for (let i = 0; i < info.count; i += 128) {
                levels.push(...await probe.capture.read(i, Math.min(128, info.count - i)));
            }
            return { result, levels, hz: info.sampleHz };
        } finally { await probe.capture.cancel(); }
    }

    const muxes = [[0, 1, 4], [0, 1, 3, 4], [0, 1, 2, 4], [0, 3]]
        .flatMap((functions, pin) => functions.map(selector => [pin, selector]));
    await lane("Documented mux select and restore", muxes, async ([pin, selector]) => {
        assert.equal(await request("M", pin, selector), 3);
    });
    const rejectedMuxes = Array.from({ length: 32 }, (_, i) => [i >> 3, i & 7])
        .filter(([pin, selector]) => !muxes.some(([p, s]) => p === pin && s === selector));
    await lane("Unsupported or drive-conflicting mux selection rejected", rejectedMuxes, async ([pin, selector]) => {
        assert.equal(await request("M", pin, selector), 0);
    });

    for (const [pad, pin] of [[0, 13], [2, 12]]) {
        const widths = Array.from({ length: 10 }, () => 120 + next() % 1600);
        await lane(`GPIO${pad} open-drain pulse to GP${pin}`, widths, async us => {
            const { result, levels, hz } = await capture(pin, () => request("G", pad, us * 52));
            assert.equal(result, 3);
            const widths = [];
            let start = 0;
            for (let i = 0; i < levels.length; ++i) {
                if (levels[i] && (i === 0 || !levels[i - 1])) widths.push((i - start) * 1e6 / hz);
                if (i && !levels[i] && levels[i - 1]) start = i;
            }
            assert.ok(widths.some(width => Math.abs(width - us) <= 5), `expected ${us} µs, measured ${widths.join(", ")} µs`);
            assert.equal((await probe.gpio.status(pin)).outputEnabled, false);
        });
    }

    const txValues = [0x00, 0xff, 0x55, 0xaa, ...Array.from({ length: 8 }, () => next() & 255)];
    for (const [label, op] of [["UART1 TX", "U"], ["UART0 backup TX", "B"]]) {
        await lane(`${label} on GPIO2 captured by GP12`, txValues, async value => {
            const { result, levels, hz } = await capture(12, () => request(op, value, 4));
            assert.equal(result, 1);
            const bit = hz / 115200;
            for (let frame = 0; frame < 4; ++frame) {
                let actual = 0;
                for (let b = 0; b < 8; ++b) {
                    if (levels[Math.floor((frame * 10 + b + 1.5) * bit)]) actual |= 1 << b;
                }
                assert.ok(!levels[Math.floor((frame * 10 + 0.5) * bit)]);
                assert.ok(levels[Math.floor((frame * 10 + 9.5) * bit)]);
                assert.equal(actual, value);
            }
        });
    }

    await lane("FRC1 prescaler and randomized reload", [1, 16, 256].flatMap((scale, divider) =>
        Array.from({ length: 8 }, () => [divider, scale, 32 + (next() % Math.floor(85000 / scale))])),
    async ([divider, scale, ticks]) => {
        const actual = await request("T", divider, ticks);
        assert.ok(Math.abs(actual - scale * ticks) <= 550, `expected ${scale * ticks} cycles, measured ${actual}`);
    });
    for (const [name, rtc] of [["HSPI buffer", 0], ["RTC user RAM", 1]]) {
        await lane(name + " write/read/restore", [0, 0xffffffff, ...Array.from({ length: 14 }, next)], async value => {
            assert.equal(await request("S", rtc, value), 15);
        });
    }
    await lane("I2S TX chained DMA", Array.from({ length: 16 }, (_, index) => [4 * (index + 1), next()]),
        async ([bytes, value]) => assert.equal(await request("D", bytes, value), 5));
    await lane("HSPI master transfer and register restore",
        [1, 8, 16, 32, ...Array.from({ length: 12 }, () => 1 + next() % 32)].map(bits => [bits, next()]),
        async ([bits, value]) => assert.equal(await request("H", bits, value), 7));
    await lane("I2S TX word-select on GPIO2 captured by GP12",
        Array.from({ length: 8 }, () => [4 * (1 + next() % 16), next()]), async ([bytes, value]) => {
            const { result, levels } = await capture(12, () => request("I", bytes, value));
            assert.equal(result, 5);
            const edges = levels.filter((level, index) => index > 0 && level !== levels[index - 1]).length;
            assert.ok(edges >= 10, `expected I2S word-select transitions, measured ${edges}`);
        });
    await lane("Out-of-range peripheral operations rejected", [
        ["G", 1, 52000, 16], ["G", 2, 5199, 16], ["G", 0, 156001, 16],
        ["U", 256, 4, 0], ["B", 0x55, 0, 0], ["B", 0x55, 17, 0],
        ["T", 3, 32, 0], ["T", 0, 31, 0], ["T", 2, 100000, 0],
        ["H", 0, next(), 0], ["H", 33, next(), 0], ["S", 2, next(), 0],
        ["D", 3, next(), 0], ["I", 65, next(), 0], ["D", 23, next(), 0],
    ], async ([op, a, b, expected]) => assert.equal(await request(op, a, b), expected));
    const program = "12c1f0302230d0221140228022610062010172110170263016850050228052c5ff5665ff12c110800000";
    await exchange(loadCommand(program.padEnd(Math.ceil(program.length / 8) * 8, "0")), /OK load/);
    await lane("UART0 full duplex and CPU reference", Array.from({ length: 32 }, () => [next(), next(), next(), next() & 255]),
        async argv => {
            const [a, b, c, n] = argv;
            const word = (((a ^ b) << 3) + c) >>> 0;
            const expected = ((word >>> 8 & 255) ^ (word >>> 16)) + n * (n + 1) / 2;
            const [, result] = await exchange(`R ${argv.map(hex32).join(" ")}`, /OK ([0-9a-f]{8}) [0-9a-f]{8}/);
            assert.equal(result, hex32(expected));
        });

    if (failures.length) throw new AggregateError(failures, "Seeded sweep failures");
}

async function qualify(params) {
    await exchange(`R ${params}`, /ERR unarmed/);
    await exchange(loadCommand("3022808000000000"), /OK load/);
    await exchange("L 00000000 00000000", /ERR image/);
    await exchange("R 0", /ERR args/);
    await exchange("I", /INFO 1 40107c00 00000008/);
    const [, cycleHex] = await exchange(`R ${params}`, /RUN\r?\nOK 00000043 ([0-9a-f]{8})/);
    assert.ok(parseInt(cycleHex, 16) > 0);
    await exchange("R ffffffff 00000002 00000000 00000000", /OK 00000001 [0-9a-f]{8}/);
    await exchange(loadCommand("3022808000000000".padEnd(2048, "0")), /OK load/);
    await exchange("I", /INFO 1 40107c00 00000400/);
    await exchange(`R ${params}`, /OK 00000043 [0-9a-f]{8}/);
    await exchange("L " + "0".repeat(2070), /ERR line/);
    await exchange("I", /INFO 1 40107c00 00000400/);
    console.log(`Function returned 0x43 in ${parseInt(cycleHex, 16)} cycles. Maximum upload, overflow recovery and argument checks passed.`);

    const failures = [];
    async function check(name, run) {
        try { await run(); }
        catch (error) {
            failures.push(new Error(name, { cause: error }));
            console.error(name, error.message);
        }
    }

    await check("CPU branch and memory", async () => {
        // CALL0 function: XOR, shift, add, stack store, byte and halfword
        // reload, then a conditional loop. Arguments select both paths.
        const program = "12c1f0302230d0221140228022610062010172110170263016850050228052c5ff5665ff12c110800000";
        await exchange(loadCommand(program.padEnd(Math.ceil(program.length / 8) * 8, "0")), /OK load/);
        const a = 0xfeeddccd, b = 0x12345678, c = 0xdeadbeef;
        const word = (((a ^ b) << 3) + c) >>> 0;
        const base = (word >>> 8 & 255) ^ (word >>> 16);
        const toHex = value => value.toString(16).padStart(8, "0");
        for (const n of [0, 1, 16, 255]) {
            const expected = toHex(base + n * (n + 1) / 2);
            const [, actual, cycles] = await exchange(`R ${[a, b, c, n].map(toHex).join(" ")}`, /OK ([0-9a-f]{8}) ([0-9a-f]{8})/);
            assert.equal(actual, expected);
            console.log(`CPU loop ${n}: ${parseInt(cycles, 16)} cycles`);
        }
    });

    await check("GPIO2 silicon loopback", async () => {
        await probe.capture.start({ hz: 1000000, count: 4096, mask: 1 << 12, mode: 2, pin: 12 });
        try {
            const [, flags] = await exchange("T G", /TEST G ([0-9a-f]{8})/);
            assert.equal(flags, "00000003", "GPIO2 input sampled low then high");
            let status;
            for (let i = 0; i < 10; ++i) {
                status = await probe.capture.status();
                if (status.state !== "running") break;
                await wait(10);
            }
            assert.equal(status.state, "done");
            const samples = [];
            for (let i = 0; i < status.count; i += 128) samples.push(...await probe.capture.read(i, Math.min(128, status.count - i)));
            const width = samples.findIndex(value => value !== 0) * 1e6 / status.sampleHz;
            assert.ok(width >= 990 && width <= 1010, `Unexpected GPIO2 low width: ${width} us`);
            assert.equal((await probe.gpio.status(12)).outputEnabled, false);
            console.log(`GPIO2 pulse: ${width} µs at ${status.sampleHz} samples/s`);
        } finally { await probe.capture.cancel(); }
    });

    await check("FRC1 timer", async () => {
        for (const [command, ticks, divider] of [["F", 80000, 1], ["T", 5000, 16], ["S", 320, 256]]) {
            const [, hex] = await exchange(`T ${command}`, new RegExp(`TEST ${command} ([0-9a-f]{8})`));
            const cycles = parseInt(hex, 16);
            const nominal = ticks * divider;
            assert.ok(cycles >= nominal - 300 && cycles <= nominal + 500, `FRC1 /${divider} elapsed ${cycles} cycles`);
            console.log(`FRC1 ${ticks} ticks at divide-by-${divider}: ${cycles} CPU cycles`);
        }
    });

    await check("FRC2 counter", async () => {
        const [, hex] = await exchange("T C", /TEST C ([0-9a-f]{8})/);
        const ticks = parseInt(hex, 16);
        assert.ok(ticks >= 51700 && ticks <= 52300, `Unexpected FRC2 delta: ${ticks}`);
        console.log(`FRC2 advanced ${ticks} ticks over 52000 CPU cycles`);
    });

    await check("I2S SLC DMA", async () => {
        for (let i = 0; i < 3; ++i) {
            const [, flags] = await exchange("T D", /TEST D ([0-9a-f]{8})/);
            assert.equal(flags, "00000005", "Expected EOF for descriptor 2 with no RX descriptor error");
        }
        console.log("I2S TX DMA reached EOF on descriptor 2 in three consecutive runs");
    });

    if (option === "--sweep") {
        await check("Seeded sweep", () => sweep(parseInt(seedArg ?? "8266015e", 16)));
    }

    await exchange(loadCommand("06ffff00"), /OK load/);
    incoming = Buffer.alloc(0);
    await call("write", `R ${params}\n`);
    await until(() => incoming.includes("RUN"), "watchdog payload entry");
    const watchdogStart = performance.now();
    await call("update", { baudRate: fixture.bootCapture.baud });
    await until(() => /rst cause:4/.test(incoming.toString("latin1")), "hardware watchdog reset", 5000);
    console.log(`Hardware watchdog reset passed (${Math.round(performance.now() - watchdogStart)} ms to ROM banner, host observed)`);
    if (option === "--installed") {
        await call("update", { baudRate: 115200 });
        await wait(100);
        await exchange("I", /INFO 1 40107c00 00000000/);
        console.log("Watchdog reboot returned to the installed monitor with an empty slot");
    }
    if (failures.length) throw new AggregateError(failures, "One or more silicon qualification cases failed");
}
