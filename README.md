# Cortex-probe

Cortex-probe is an open-source hardware-in-the-loop (HIL) instrument, multi-architecture flasher/debugger, and digital logic analyzer built on an **RP2350A**. It applies signals to a target MCU, captures hardware-timestamped responses via PIO and DMA, and replays silicon measurements in [Cortex-emu](https://github.com/Jozo132/cortex-emu) so firmware changes can be validated offline before flashing hardware.

A single `blackpill-connected` RP2350A firmware ships **Arm SWD/JTAG**, **WCH SWIO / 2-wire RVSWD**, and **Nuvoton ICP/OCD** transports together and switches targets, pinouts, and electrical policies at runtime via persisted fixture policies (`cortex-probe fixture POLICY.json`) without rebuilding or reflashing the probe.

## What you can do with it

- **Flash and debug multiple MCU families natively.** Program flash, inspect registers/RAM, and launch a native GDB/RSP server (`--native`) for Arm Cortex-M (SWD), WCH RISC-V (1-wire SWIO and 2-wire RVSWD), and Nuvoton 8051 (ICP/OCD) from one RP2350 probe.
- **Characterize peripherals and capture waveforms.** Run seeded target experiments, capture digital waveforms via PIO/DMA, drive bounded hardware stimulus, and compare silicon traces against Cortex-emu.
- **Catch firmware regressions offline.** Run baseline and candidate ELFs in fresh emulator instances against recorded silicon fixtures (for example, predicting an STM32F103 256-byte DMA deadline miss of **1,635** vs **419** cycles before touching hardware — [details](docs/profile-a-downstream-prediction-20261205.md)).

## Native flashers, debuggers, and transports

| Transport | Qualified targets | Features | Current limitations |
| --- | --- | --- | --- |
| **Arm SWD / JTAG** | STM32F103C8, STM32C011F6, MM32F0010A1T | Native Master SWD flasher & GDB/RSP server, CMSIS-DAP v2, JTAG TAP chain discovery, hardware-verified receiver-policy driven stimulus, PIO/DMA capture & streaming | Physical JTAG core debugging and boundary-cell pin mapping remain open. [STM32 bench](docs/profile-a-bench-20261205.md) · [MM32 sweep](docs/mm32-sweep.md) |
| **WCH SWIO** | CH32V003F4P6 | Native Master SWIO flasher & GDB/RSP server, Ardulink / `minichlink` compatibility, passive PIO/DMA capture | Outputs stay passive (`outputs: 0`); SWIO/NRST share pads with select timer remaps. [WCH bench](evidence/ch32v003/native-debug.md) |
| **WCH 2-wire RVSWD** | CH32V307VCT6, CH32V208WBU6 | Native 2 MHz PIO 2-wire RVSWD flasher (resident 256-byte fast-page SRAM stub, ~4.5–4.6 KB/s, clean `ndmreset`+`haltreq` before programming), GDB/RSP server, CSRs/FPU, 4 HW breakpoints + SRAM `c.ebreak` SW breakpoints, option bytes & RDPR unlock | [WCH RVSWD](docs/wch-rvswd.md) |
| **Nuvoton ICP / OCD** | N76E003AT20 | Native Master ICP flasher (APROM, LDROM, CONFIG, chip erase), native OCD GDB/RSP server (halt, step, resume, 15 registers, DATA/IDATA/XDATA), scoped open-harness driven stimulus, passive capture | Digital 3.3 V stimulus only (no DAC or variable VDD for analog/BOD ramps); debug pins (`P0.2`/`P1.6`) are shared with UART1 and remapped I²C during active debug. [ICP](docs/n76e003-icp.md) · [OCD](docs/n76e003-ocd.md) · [Calibration](evidence/n76e003/response-calibration.md) |
| **USB Tunnel / HIL Modules** | Generic / RP2350 | Standalone UART0 Tunnel on GP16/GP17, software loopback, experimental ABI 4 programmable HIL modules | See [Programmable HIL Modules](docs/modules.md) and [Universal I/O routing](docs/io-routing.md). |

## Quick start

### Try it without hardware

Replay a recorded STM32F103 silicon ADC fixture in Node.js 22+ with LLVM (`clang` + `wasm-ld`):

```sh
git submodule update --init tools/cortex-emu
npm --prefix tools/cortex-emu run build
node host/cli/replay-characterization.js \
  evidence/stm32f103/adc-vrefint-verified-20261204.json \
  tools/cortex-emu/wasm/dist/cortex_emu.wasm --verify-all
```

### Use a connected RP2350 probe

```sh
npm --prefix host ci
node host/cli/cortex-probe.js list
node host/cli/cortex-probe.js --serial YOUR_SERIAL fixture host/targets/n76e003-at20-gpio.json
node host/cli/cortex-probe.js --serial YOUR_SERIAL debug-info
node host/cli/cortex-probe.js --serial YOUR_SERIAL program firmware.bin --native
node host/cli/cortex-probe.js --serial YOUR_SERIAL debug --native
```

Switch fixtures at runtime by applying any policy in [host/targets/](host/targets/) (e.g., `stm32f103-profile-a2-runtime.json`, `ch32v003-blackpill.json`, `n76e003-at20-gpio.json`). See the [hardware testing runbook](docs/hardware-testing-runbook.md) before driving target lines.

## Hardware coverage

<!-- hardware-coverage:start -->

**23 device profiles across 5 architectures** · [Coverage specification](docs/hardware-coverage.md) · [Unified inventory](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/unified-support-matrix.json) · [Native debug protocol coverage](docs/probe-coverage-report.md#native-debug-protocols)

Fractions count applicable inventory entries marked `implemented` or `verified`. Peripheral gaps count partial or unimplemented entries, including virtual interfaces with limited coverage. RISC-V CPU features count configured extensions. Xtensa CPU features count applicable instruction groups. ARMv5TE counts capability groups and package signal routes, including virtual UART links.

**Native C** and **WASM** link to offline scope. **Core cases** exercise the processor model. **Profile checks** exercise device selection and inventory. **Device cases** exercise target behavior. **Silicon agreement** links to physical observations. A dash marks an unlisted inventory or evidence link.

| Target | Architecture | Core | CPU features | Peripherals | AF routes | Peripheral gaps | Native C | WASM | Silicon agreement | Model timing |
| --- | --- | --- | ---: | ---: | ---: | ---: | --- | --- | --- | --- |
| [STM32C011F6](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/mcu-matrix.json) | cortex-m | M0+ | 7/7 | 20/24 | 9/19 | 4 | [Device cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#stm32c011-native-c) | [Device cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#stm32c011-wasm) | [Recorded cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/README.md#recorded-cortex-m-calibration) | silicon-calibrated-recorded |
| [STM32F103C8](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/mcu-matrix.json) | cortex-m | M3 | 6/7 | 25/30 | 20/24 | 5 | [Device cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#stm32f103c8-native-c) | [Device cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#stm32f103c8-wasm) | [Recorded cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/docs/stm32f103-timing.md) | silicon-calibrated-recorded |
| [STM32F401RC](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/mcu-matrix.json) | cortex-m | M4 | 4/7 | 5/37 | 1/14 | 32 | [Device cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#stm32f401rc-native-c) | [Device cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#stm32f401rc-wasm) | [Recorded cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/docs/stm32f401-timing.md) | partial-silicon-calibration |
| [MM32F0010](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/mcu-matrix.json) | cortex-m | M0 | 4/5 | 12/17 | 24/27 | 5 | [Device cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#mm32f0010-native-c) | [Device cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#mm32f0010-wasm) | [Recorded cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/README.md#recorded-cortex-m-calibration) | silicon-calibrated-recorded |
| [RP2350A](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/mcu-matrix.json) | cortex-m | M33 | 7/7 | 27/27 | 12/12 | 0 | [Device cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#rp2350a-native-c) | [Device cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#rp2350a-wasm) | [Recorded cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/README.md#recorded-cortex-m-calibration) | silicon-calibrated-recorded |
| [STM32H743VIT6](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/mcu-matrix.json) | cortex-m | M7 | 4/7 | 8/34 | 0/12 | 26 | [Device cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#stm32h743vit6-native-c) | — | — | datasheet-estimated |
| [STM32H723VGT6](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/mcu-matrix.json) | cortex-m | M7 | 4/7 | 8/31 | 0/10 | 23 | [Device cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#stm32h723vgt6-native-c) | — | — | datasheet-estimated |
| [STM32G431CB](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/mcu-matrix.json) | cortex-m | M4 | 4/6 | 7/35 | 0/12 | 28 | [Profile checks](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#stm32g431cb-native-c) | — | — | datasheet-estimated |
| [STM32WB55CG](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/mcu-matrix.json) | cortex-m | M4 | 4/7 | 8/29 | 0/10 | 21 | [Device cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#stm32wb55cg-native-c) | — | — | datasheet-estimated |
| [Air105 (MH1903S)](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/mcu-matrix.json) | cortex-m | M4 | 5/7 | 4/31 | 0/22 | 27 | [Device cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#air105-native-c) | — | — | datasheet-estimated |
| [STM32N657X0](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/mcu-matrix.json) | cortex-m | M55 | 4/8 | 8/28 | 0/10 | 20 | [Device cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#stm32n657x0-native-c) | — | — | datasheet-estimated |
| [Renesas RA8M1 (R7FA8M1AF)](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/mcu-matrix.json) | cortex-m | M85 | 4/9 | 4/29 | 0/11 | 25 | [Device cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#ra8m1-native-c) | — | — | datasheet-estimated |
| [Nordic nRF52840 (QIAA)](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/mcu-matrix.json) | cortex-m | M4 | 6/6 | 15/18 | 12/12 | 3 | [Device cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#nrf52840-native-c) | [Device cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#nrf52840-wasm) | [Recorded cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/docs/nrf52840-timing.md) | partial-silicon-calibration |
| [WinnerMicro W600 (W600-PICO)](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/mcu-matrix.json) | cortex-m | M3 | 6/6 | 15/15 | 8/8 | 0 | [Device cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#w600-native-c) | [Device cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#w600-wasm) | [Recorded cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/docs/w600-timing.md) | partial-silicon-calibration |
| [Beken BL2028N](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/bl2028n.json) | armv5te | ARM968E-S (family reference) | [12/16 capability groups](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/bl2028n.json) | 10/24 · 13 partial | 4/44 | 14 | [37/40 groups](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#bl2028n-native-c) | [Device cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#bl2028n-wasm) | [Recorded cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/bl2028n-timing.json) · [30 groups](#bl2028n-checks) | partial-silicon-calibration |
| [N76E003AT20](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/n76e003-matrix.json) | mcs51 | 8051 (1T) | [255 opcode encodings](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/n76e003-matrix.json) | 10/18 · 8 partial | 52/57 | 8 | [Device cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#n76e003-native-c) | [Device cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#n76e003-wasm) | [Recorded cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/n76e003-peripheral-evidence.md) | partial-silicon-calibration |
| [RP2350 (Hazard3)](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/riscv-instructions.json) | riscv32 | Hazard3 | [18 configured extensions](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/riscv-instructions.json) | 27/27 | 12/12 | 0 | [Core cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#rp2350-rv-native-c) | [Device cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#rp2350-rv-wasm) | [Recorded cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/tests/hardware/rp2350-rv-timing-qualification.json) | silicon-calibrated-recorded |
| [WCH CH32V003](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/ch32v003-matrix.json) | riscv32 | QingKe V2A | [5 configured extensions](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/riscv-instructions.json) | 21/21 | 44/97 | 0 | [Device cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#ch32v003-native-c) | [Device cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#ch32v003-wasm) | [Partial comparison](https://github.com/Jozo132/cortex-probe/blob/master/evidence/ch32v003/probe-calibration.md) | partial-silicon-calibration |
| [WCH CH32V307VCT6](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/ch32v307-matrix.json) | riscv32 | QingKe V4F | [9 configured extensions](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/riscv-instructions.json) | 17/25 | — | 8 | [Device cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#ch32v307vct6-native-c) | [Device cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#ch32v307vct6-wasm) | — | datasheet-estimated |
| [WCH CH32V208WBU6](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/ch32v208-matrix.json) | riscv32 | QingKe V4C | [8 configured extensions](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/riscv-instructions.json) | 14/17 | 14/18 | 3 | [Device cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#ch32v208wbu6-native-c) | [Device cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#ch32v208wbu6-wasm) | — | partial-silicon-calibration |
| [Espressif ESP32-C3](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/esp32c3-matrix.json) | riscv32 | RV32IMC | [7 configured extensions](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/riscv-instructions.json) | 20/29 | — | 9 | [Device cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#esp32c3-native-c) | [Device cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#esp32c3-wasm) | — | datasheet-estimated |
| [Espressif ESP8266EX](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/esp8266-matrix.json) | xtensa | LX106 | [5/8 instruction groups](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/xtensa-instructions.json) | 4/10 | — | 6 | [Core cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#esp8266-native-c) | [Device cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#esp8266-wasm) | [Recorded cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/docs/esp8266-iq-estimator.md#silicon-evidence) | datasheet-estimated |
| [Espressif ESP32 (Original)](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/esp32-matrix.json) | xtensa | LX6 | [13/13 instruction groups](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/xtensa-instructions.json) | 9/11 | — | 2 | [Core cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#esp32-native-c) | [Device cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#esp32-wasm) | — | datasheet-estimated |

<a id="bl2028n-checks"></a>
<details>
<summary>Beken BL2028N capability checks</summary>

Each group counts once when at least one case is recorded. The native cases exercise the model. Silicon observations apply only to the listed behavior at the recorded revision. Campaigns overlap.

- GPIO and timer/PWM matched 14/14 checks at `f85bbd7`.
- Seven peripheral suites matched 38/38 checks at `a5168b8`.

| Capability | Model | Native case | Silicon observation |
| --- | --- | --- | --- |
| ARM data processing | partial | `register_shifts` | f85bbd7 Bare-metal ARM suites |
| Thumb-1 data processing | implemented | `thumb_alu` | ea1d521 Thumb-1 ITCM routines |
| Branch and exchange | implemented | `linked_exchange` | f99b54d ARM and Thumb interworking |
| Single transfers | implemented | `halfword_transfers` | f85bbd7 Bare-metal ARM/Thumb loads and stores |
| Multiple transfers | implemented | `thumb_ldm_base` | — |
| Doubleword transfers | implemented | `dsp_and_wait` | f99b54d LDRD and STRD at addresses 4 modulo 8 |
| Swap | implemented | `swap_memory` | — |
| Integer multiply | implemented | `multiply` | — |
| DSP arithmetic | implemented | `dsp_and_wait` | — |
| Leading zero count | implemented | `saved_status` | — |
| Status registers | implemented | `modern_pwm_groups` | f85bbd7 Immediate MSR |
| Exception delivery | implemented | `exceptions` | — |
| Wait for interrupt | implemented | `dsp_and_wait` | — |
| System control | partial | `irda_and_cp15` | 777ac45 MIDR and TCMTR |
| Aborts | unimplemented | — | — |
| Cache control | unimplemented | — | — |
| Clock and power | partial | `silicon_bus_halt_negative_cases` | ea1d521 Powered-down and clock-gated bus stalls |
| Interrupt controller | implemented | `seeded_pad_interrupts` | 95078a2 IRQ suite |
| GPIO | implemented | `downloader_sweep` | f85bbd7 Mux mask and GPIO readback |
| Timers | implemented | `timer_clock_profile` | f85bbd7 Timer and PWM checks |
| Calendar | implemented | `calendar_mpb_phy_xvr_blocks` | ea1d521 Reload dwell and watchdog retention |
| Watchdog | implemented | `watchdog_and_gpio_outputs` | a5168b8 Key and period readback |
| PWM | partial | `modern_pwm_groups` | 4a8f117 Independent group gates and latch requests |
| Flash | implemented | `flash_program` | 4a8f117 Protected commands and XIP stores |
| DMA | implemented | `dma_concurrent` | a5168b8 DMA suite |
| UART1 | implemented | `meter_uart` | 95078a2 UART suite |
| UART2 | implemented | `uart_routes` | 95078a2 UART suite |
| I2C1 | partial | `i2c_empty_bus` | 95078a2 I²C1 suite |
| I2C2 | partial | `irda_and_cp15` | 95078a2 Control, status and data registers |
| SPI | partial | `irda_and_cp15` | 95078a2 Configuration and idle status |
| SDIO | partial | `irda_and_cp15` | 1b60548 Reset values, command completion and status clearing |
| IrDA | partial | `irda_and_cp15` | 777ac45 Reset values and write masks |
| SARADC | partial | `adc_wakeup` | a5168b8 Mode and calibration gates |
| eFuse | partial | `startup_registers` | 777ac45 Blank read completion |
| Logic analyzer | partial | `irda_and_cp15` | 1b60548 Configuration and sample status |
| Random source | implemented | `radio_control` | a5168b8 Control mask, enable bit and 4a8f117 disabled reads |
| Wi-Fi MAC | partial | `mac_airtime` | f917534 Airtime and station slot lookup |
| BLE controller | partial | `radio_control` | f917534 Interrupt status masking |
| Radio control | partial | `calendar_mpb_phy_xvr_blocks` | ea1d521 Clock gates and register access |
| RF | unimplemented | — | — |

</details>

<details>
<summary>Verified Cortex-M peripheral groups</summary>

Each fraction counts entries marked `verified`. A dot means the group has no listed entries. Serial includes UART, USART, SCI, SPI and I²C.

| Target | GPIO | Timer | Serial | Analog | DMA | CRC |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| STM32C011F6 | 4/4 | 5/5 | 1/3 | 1/1 | 2/2 | 1/1 |
| STM32F103C8 | 3/4 | 4/4 | 3/7 | 1/2 | 1/1 | 0/1 |
| STM32F401RC | 1/5 | 1/8 | 0/10 | 0/1 | 0/2 | 1/1 |
| MM32F0010 | 2/2 | 3/3 | 0/4 | 1/1 | · | 1/1 |
| RP2350A | 2/2 | 3/3 | 6/6 | 1/1 | 1/1 | · |
| STM32H743VIT6 | 0/5 | 0/6 | 0/6 | 0/1 | 0/2 | 0/1 |
| STM32H723VGT6 | 0/5 | 0/5 | 0/4 | 0/1 | 0/1 | 0/1 |
| STM32G431CB | 0/3 | 0/7 | 0/8 | 0/2 | 0/2 | 0/1 |
| STM32WB55CG | 0/4 | 0/4 | 0/4 | 0/1 | 0/2 | 0/1 |
| Air105 (MH1903S) | 0/1 | 0/1 | 0/11 | 0/2 | 0/1 | 0/1 |
| STM32N657X0 | 0/5 | 0/3 | 0/4 | 0/1 | 0/2 | 0/1 |
| Renesas RA8M1 (R7FA8M1AF) | 0/1 | 0/4 | 0/6 | 0/3 | 0/1 | 0/1 |
| Nordic nRF52840 (QIAA) | 2/2 | 2/2 | 2/2 | 1/2 | · | · |
| WinnerMicro W600 (W600-PICO) | 1/1 | 2/2 | 2/2 | · | 1/1 | · |

</details>

### Recorded STM32F103 Profile A results

[Archived evidence](evidence/stm32f103/profile-a-gpio-af-summary-20261205.json) from 2026-12-05 against Cortex-emu `88318229`. Repeated controls count toward replay totals. Each row has its own denominator.

| Campaign | Unit | Matched | Mismatch | Inconclusive | Blocked | Untested | Unsupported |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| GPIO/AF | Cases | 352/354 | 0 | 2 | 0 | 0 | 0 |
| Held-out GPIO/AF | Cases | 352/354 | 0 | 2 | 0 | 0 | 0 |
| GPIO/AF alone | Routes | 36/43 | 0 | 2 | 4 | 1 | 0 |
| Baseline | Frames | 558/566 | 0 | 8 | 0 | 0 | 0 |

The primary campaign records **16 timing-qualified routes**. These overlap functional results. See the [route breakdown](docs/profile-a-gpio-af-20261205.md) for the separate ADC campaign.

**MM32F0010A1T** · 30 archived silicon signatures cover CPU and interrupts, timers, GPIO, ADC sequencing, serial registers, CRC, clock and power registers, and scratch flash. The same campaign notes record input routes and relative timing. See the [campaign results and measurement limits](docs/mm32-sweep.md).

### Recorded CH32V003 results

[Probe report](evidence/ch32v003/probe-calibration.md)

| Area | Recorded coverage |
| --- | --- |
| WCH SWIO baseline | 40 attach cycles, 4,096 DATA0 pairs with 0 mismatches, and 1,788 flash bytes verified. GDB single-step passed. The original minichlink test used a target reboot after detach. [Current debug coverage](docs/probe-coverage-report.md#native-debug-protocols) |
| Passive capture | TIM1/TIM2 PWM, software GPIO, UART TX bit timing, and 664 decoded SPI frames with 0 mismatches. |
| Emulator replay | Same-image GPIO readback, software EXTI/PFIC, SRAM DMA and I²C configuration. Replay revision `cf89b4a1`. |
| Timing | Equivalent 32-bit SysTick kernels match 17 of 18 recorded windows. The halfword-offset Flash 0 WS load loop takes 895 vs. 897 silicon ticks. Compressed and concurrent timing remain unqualified. Model calibration remains `partial-silicon-calibration`. |

#### CH32V003 AF and seeded calibration

**49/97 pin/selector entries observed on silicon**, including 39 PWM routes. 20 complete frames exercised 4 seeds. 5 timer routes share the reserved SWIO and NRST pads. [Campaign evidence and open configurations](evidence/ch32v003/af-calibration.md)

The bench recorded 780 PWM observations, 80 UART slots, 40 SPI slots and 128 internal-reference conversions. The model suite covers 1536 timer configurations, 512 ADC configurations and 256 byte sequences per virtual serial controller.

Refresh with `node scripts/coverage.cjs --write` or run `node scripts/coverage.cjs --watch` while editing.

<!-- hardware-coverage:end -->

## Documentation and developer resources

| Topic | Start here |
| --- | --- |
| Bench procedures, fixtures & calibration | [Hardware testing runbook](docs/hardware-testing-runbook.md) · [Native debug coverage report](docs/probe-coverage-report.md) |
| Probe architecture, wiring & wire protocol | [Architecture and electrical limits](docs/architecture.md) · [Master wire protocol](docs/protocol.md) · [Host SDK](host/src/index.js) |
| Programmable HIL modules & I/O routing | [Programmable HIL Modules](docs/modules.md) · [Universal I/O routing](docs/io-routing.md) · [Native Macro Programs](docs/macro-programs.md) |
| Offline ELF regression & characterization | [Baseline vs. candidate ELF walkthrough](docs/characterization.md#offline-baseline-versus-candidate-elf) · [JTAG discovery](docs/jtag-auto-discovery.md) |
| Local CI, Git hooks & firmware builds | Run `node scripts/ci.cjs native`, `host`, or `firmware` (requires Pico SDK 2.2.0); install hooks with `node scripts/git-checks.cjs install` |
| Target profiles & evidence archives | [Target policies](host/targets/) · [Bench evidence](evidence/) · [Pinout tools](docs/pinout.md) |

[MIT license](LICENSE)
