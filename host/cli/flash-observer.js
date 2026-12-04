#!/usr/bin/env node
// @ts-check
"use strict";

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { CortexProbe } from "../src/index.js";
import { SwdMemory } from "../src/swd.js";
import { createStm32Programmer } from "../src/stm32-programmer.js";

const { values } = parseArgs({ options: {
    serial: { type: "string" }, "wicro-root": { type: "string" }, "confirm-write": { type: "boolean" }
} });
assert.match(values.serial ?? "", /^[0-9a-f]{16}$/i, "Select an explicit probe --serial");
assert.ok(values["confirm-write"], "Pass --confirm-write to authorize erasing occupied STM32 flash pages");
assert.ok(values["wicro-root"], "Provide the existing local Wicro checkout with --wicro-root");
const wicro = await import(pathToFileURL(resolve(values["wicro-root"], "packages/programmers/src/stlink.js")).href);
const image = await readFile(new URL("../../targets/stm32f103c8/pinout-observer/.wicro/build/firmware.bin", import.meta.url));
const probe = await CortexProbe.connect({ serial: values.serial });
const memory = new SwdMemory(probe);
let programming = false;
try {
    await memory.open();
    const programmer = createStm32Programmer(wicro.StLinkProbe, memory, image,
        event => console.error(event.message));
    const target = await programmer.identify();
    wicro.validateStm32F103Image(image, target.capacity);
    console.error(`Identified STM32 ID 0x${target.idcode.toString(16)}, ${target.capacity} bytes, UID ${target.uid}`);
    programming = true;
    const result = await programmer.writeFlash(image, { capacity: target.capacity, expectedUid: target.uid });
    programming = false;
    console.log(JSON.stringify({ ...result, imageSha256: createHash("sha256").update(image).digest("hex"),
        probeSerial: values.serial, optionBytesChanged: false }, null, 2));
} finally {
    if (programming) {
        try {
            await delay(100);
            const status = await memory.read32(0x4002200c);
            if (status & 1) throw new Error("Flash controller remains busy");
            await memory.write32(0x40022010, 0x80);
            if (!((await memory.read32(0x40022010)) & 0x80)) throw new Error("Lock bit not set");
            console.error("STM32 flash controller locked after failure");
        } catch (error) { console.error("WARNING: could not verify STM32 flash lock:", error); }
    }
    await memory.close().catch(error => console.error("SWD release failed:", error));
    await probe.close();
}