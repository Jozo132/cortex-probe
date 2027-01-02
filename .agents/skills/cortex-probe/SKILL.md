---
name: cortex-probe
description: >-
  Use when operating a connected RP2350A Cortex-probe bench instrument, flashing
  or debugging target MCUs (Arm SWD/JTAG, WCH SWIO/RVSWD, Nuvoton ICP/OCD, Beken
  UART), capturing hardware-timestamped waveforms, driving bounded GPIO stimulus,
  authoring or running custom embedded HIL modules (state machines, plant models,
  automated test logic on Core 1), using the USB UART tunnel, or replaying
  silicon evidence in Cortex-emu.
---

# Cortex-probe Agent Skill

RP2350A hardware-in-the-loop (HIL) probe, multi-architecture flasher/debugger,
logic analyzer, and USB-UART tunnel. One `blackpill-connected` firmware ships
all transports; switch targets and pin policies at runtime with `fixture`
(never rebuild or reflash the probe for a target/wiring change).

## Capabilities at a Glance

| Capability | Targets / Interfaces | Notes |
| --- | --- | --- |
| **Arm SWD / JTAG** | STM32F103, STM32C011, MM32F0010, nRF52840, W600, BL2028N (JTAG via OpenOCD) | Native Master SWD flasher + GDB/RSP, CMSIS-DAP v2, JTAG TAP discovery |
| **WCH SWIO (1-wire)** | CH32V003 | Native flasher + GDB/RSP, `minichlink` compatible, passive capture |
| **WCH RVSWD (2-wire)** | CH32V307, CH32V208 | 2 MHz PIO flasher (~4.5 KB/s), GDB/RSP, 4 HW BP + SRAM `c.ebreak`, option bytes |
| **Nuvoton ICP / OCD** | N76E003 (8051) | Native APROM/LDROM/CONFIG flasher + OCD GDB/RSP, scoped driven stimulus |
| **Beken UART** | BL2028N / BK7231N | `bk-info`, `bk-read`, `bk-pins` with `--cen GP` |
| **Digital Capture** | RP2350 PIO + DMA | Hardware-timestamped edge/packed capture, VCD export, streaming (`captureStream`) |
| **Bounded Stimulus** | Authorized `outputs` mask | `stimulus.holdLow`, `stimulus.startTicks`, `gpio.driveBatch` (hardware watchdog-bounded) |
| **USB UART Tunnel** | Secondary CDC port (e.g. `/dev/ttyACM1`) | Routes target UART per fixture policy (`uart: { tx, rx }`); loopback self-test |
| **HIL Modules & Replay** | ABI 4 modules + `tools/cortex-emu` | Live/sweep/closed-loop experiments and offline WASM replay before flashing |

## CLI Quick Reference

Run from the `cortex-probe` repo root (`npm --prefix host ci` on first setup):

```sh
# 1. Discover probe & inspect state (read-only)
node host/cli/cortex-probe.js list
node host/cli/cortex-probe.js --serial "$SERIAL" info
node host/cli/cortex-probe.js --serial "$SERIAL" capabilities
node host/cli/cortex-probe.js --serial "$SERIAL" fixture          # print active policy

# 2. Switch target fixture policy at runtime (see host/targets/*.json)
node host/cli/cortex-probe.js --serial "$SERIAL" fixture host/targets/stm32f103-profile-a2-runtime.json

# 3. Native probe, flash, and GDB/RSP server
node host/cli/cortex-probe.js --serial "$SERIAL" debug-info [--auto-swap]
node host/cli/cortex-probe.js --serial "$SERIAL" program image.bin --native [--region aprom|ldrom]
node host/cli/cortex-probe.js --serial "$SERIAL" debug --native [--gdb-port 3333] [--allow-flash]

# 4. Beken UART downloader (CEN reset pin required)
node host/cli/cortex-probe.js --serial "$SERIAL" bk-info --cen 7
node host/cli/cortex-probe.js --serial "$SERIAL" bk-read dump.bin --cen 7

# 5. Capture, characterize, HIL modules, and emergency stop/recovery
node host/cli/cortex-probe.js --serial "$SERIAL" capture --mask 0x0f --vcd trace.vcd
node host/cli/cortex-probe.js --serial "$SERIAL" characterize --suite all
node host/cli/cortex-probe.js --serial "$SERIAL" stop
node host/cli/cortex-probe.js --serial "$SERIAL" recover
```

## Node.js Host API (`host/src/index.js`)

Namespaces on a connected `CortexProbe` instance:
`system`, `gpio`, `stimulus`, `capture`, `captureStream`, `tunnel`, `modules`,
`swio`, `rvswd`, `safety`, `diagnostics`, `timing`, `ioSession`, `bench`,
`macros`, `motion`, `dirPwm`, `halfBridge`.
Also exported: `listProbes`, `openDebugTarget`, `JtagTransport`, `startGdbServer`, `N76e003Debug`, `N76e003Icp`, `createReplayModel`, `replayModule`.

### Safe Pattern: Drive a Pin (Reset / Button Hold) and Restore Passive

```js
import fs from "node:fs";
import { CortexProbe } from "./host/src/index.js";

const PASSIVE = JSON.parse(fs.readFileSync("path/to/passive-fixture.json", "utf8"));
const PIN = 5; // GP5
const MASK = 1 << PIN;

const probe = await CortexProbe.connect({ serial: process.env.PROBE_SERIAL });
try {
    await probe.system.setFixture({ ...PASSIVE, outputs: MASK });
    await probe.system.openHarnessGrant(MASK, 10000); // watchdogMs: 250..30000
    await probe.gpio.receive(MASK);
    await probe.stimulus.holdLow(PIN, 5500);          // non-blocking; wait for completion
    await new Promise(r => setTimeout(r, 6000));
    await probe.gpio.release();
    await probe.system.releaseHarnessGrant();
} finally {
    await probe.close();
}

// Reopen cleanly to restore passive policy
const restore = await CortexProbe.connect({ serial: process.env.PROBE_SERIAL });
try { await restore.system.setFixture(PASSIVE); } finally { await restore.close(); }
```

### Programmable HIL Modules (Custom Embedded Logic & Plant Sims)

Run custom C/C++ state machines, sensor/actuator plant models, protocol responders,
or automated closed-loop tests directly on RP2350 Core 1 (ABI 4, Thumb M33,
no probe reflash required).

- **Limits & ABI:** Up to 64 KiB code, 16 KiB data, 1–4096 B declared stack; no
  constructors, dynamic linking, or runtime relocations. Templates: `modules/examples/counter.{c,json}` and `modules/include/module.h`.
- **Peripherals & I/O:**
  - **Logical GPIO:** `module_gpio_read(ctx, port, &lvl)` / `module_gpio_write(ctx, port, lvl)` mapped to D0–D15 via runtime `bindings` (supports live `run.rebind({ bindings })` without losing state).
  - **UART Tunnel:** Two 512 B TX/RX FIFOs for serial stimulus/responders (mutually exclusive with tunnel loopback).
  - **Telemetry & live control:** `run.patch({ values })` for atomic i32/u32 parameter updates, 64-record 64-bit-timestamped event FIFO (`run.drain()` / `run.events()`), and `run.metrics()`.
- **Execution modes:** `once`, `finite` (`durationUs` / `iterations`), `renewable` (`renewMs` lease below session watchdog), and `eventOnly` (trigger `STEP` on input changes, messages, serial RX, or patches).
- **Safety bounds:** Modules run privileged without MPU (**trusted code only**). Outputs require authorized fixture/receiver policy, start low, are inhibited by hardware alarm at cutoff, and release to passive on STOP, lease expiry, fault, or USB disconnect. A stalled callback is recovered by the system watchdog.

```sh
# Build, plan I/O, and run offline replay or live HIL sweep via CLI
node host/tools/build-module.mjs modules/examples/counter.json /tmp/counter.module "$LOAD_ADDR"
node host/cli/cortex-probe.js modules validate /tmp/counter.module
node host/cli/cortex-probe.js io plan /tmp/counter.module config.json
node host/cli/cortex-probe.js hil replay /tmp/counter.module ...   # offline Cortex-emu check first
node host/cli/cortex-probe.js --serial "$SERIAL" hil live /tmp/counter.module ...
```

```js
// Minimal JS lifecycle (probe.modules)
await probe.safety.observe(5000);
try {
    const image = await probe.modules.install(moduleBytes);
    const run = await image.start({ periodUs: 5000, renewMs: 500, parameters: { increment: 1 } });
    try {
        await run.patch({ values: { increment: 2 } });
        console.log(await run.metrics(), await run.drain());
    } finally { await run.stopAndVerifyRelease(); }
} finally { await probe.safety.release(); }
```

See `docs/modules.md` and `docs/io-routing.md` for manifest schema, route transactions, and `replayModule` (`host/src/module-emu.js`).

### Offline Replay in Cortex-emu (No Hardware Required)

```sh
npm --prefix tools/cortex-emu run build
node host/cli/replay-characterization.js \
  evidence/stm32f103/adc-vrefint-verified-20261204.json \
  tools/cortex-emu/wasm/dist/cortex_emu.wasm --verify-all
```

## Critical Rules & Operational Gotchas

1. **Always start passive and restore in `finally`.** Verify probe serial, wiring, and target identity (`debug-info` / `fixture`) before authorizing any `outputs` bitmask. Always restore the passive fixture on exit, error, or timeout.
2. **Never drive conflicting push-pull pins.** Preserve SWD/JTAG/SWIO/reset lines and shared UART/external-driver pins; check the fixture JSON before setting `outputs`.
3. **Avoid `STATUS_CONFLICT` (status 5) on `setFixture`:**
   - Close any process reading the secondary UART tunnel port (`/dev/ttyACM1`) before calling `setFixture`.
   - Release `gpio.receive()` + `releaseHarnessGrant()`, close the `CortexProbe` handle, then reopen before restoring the passive fixture.
4. **`gpio.driveBatch` limits:** Max `dwellUs: 2000` and max 4 values per batch; active-low/open-drain reset lines (e.g. `CEN`) reject driving `1` (`status 4`) — drive `0` only and release.
5. **UART tunnel capture vs GPIO grants:** The USB UART tunnel may pause while a GPIO receive/stimulus session is active; close/restore passive before reading UART output if you need uninterrupted logs.
6. **Full bench runbook:** See `docs/hardware-testing-runbook.md` and `AGENTS.md` for qualification workflows and evidence recording.
