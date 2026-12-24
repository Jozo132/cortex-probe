# Cortex-probe

Cortex-probe is an open-source hardware-in-the-loop instrument for testing embedded firmware. It uses an RP2350A to apply signals to a target MCU and observe how the firmware responds. Those measurements can be replayed in [Cortex-emu](https://github.com/Jozo132/cortex-emu), so developers can test firmware changes against known hardware behavior before flashing a board.

See [Programmable HIL Modules](docs/modules.md) for the experimental ABI 4 SDK, runtime and hardware evidence.

The current reference bench, **Profile A**, connects an RP2350A Black Pill to an STM32F103C8T6 Blue Pill over 16 digital lines and a debug interface. This repository contains the probe firmware, host SDK and CLI, target-side experiments, and recorded silicon fixtures. Cortex-emu supplies the CPU and peripheral models for offline testing.

The **N76E003AT20** fixture supports native 8051 ICP programming, OCD halt and single-step, register access, and RAM read/write through the RP2350. Its silicon timing sweep covers 255 opcode encodings, all 18 interrupt vectors, and selected peripherals. The original 72 Timer 0/1 cases still match Cortex-emu. The peripheral record includes measured timer, pin interrupt, ADC, SPI, I²C, UART, watchdog, and brown-out cases. [Fixture timing evidence](evidence/n76e003/timing-calibration.md) · [Peripheral comparison](tools/cortex-emu/coverage/n76e003-peripheral-evidence.md) · [Expanded calibration and ISR response](evidence/n76e003/peripheral-calibration.md)

## What you can do with it

- **Test a firmware patch.** Run baseline and candidate ELFs in fresh emulator instances with the same inputs. Compare application-visible results and identify the first unexpected difference.
- **Characterize a peripheral.** Run seeded experiments on the physical MCU, capture digital signals with RP2350 PIO and DMA, and compare the results with the emulator. Target-side experiments can run in batches from SRAM.
- **Use the probe as a development tool.** Program and debug over SWD, capture digital waveforms, or discover a JTAG chain. The host SDK supports Node.js and browser access through Web Serial.

For example, two small STM32 programs copied 256 bytes against a 1,000-cycle deadline. Before running either image on silicon, the emulator predicted that byte-wide DMA transfers would miss the deadline and word-wide transfers would meet it. The physical board took **1,635 cycles** and **419 cycles**, respectively. [Firmware example and timing conditions](docs/profile-a-downstream-prediction-20261205.md)

## Try it without hardware

Replay an STM32F103 ADC measurement using Node.js 20+ and LLVM with Clang and `wasm-ld`. From the repository root:

```sh
git submodule update --init tools/cortex-emu
npm --prefix tools/cortex-emu run build

node host/cli/replay-characterization.js \
  evidence/stm32f103/adc-vrefint-verified-20261204.json \
  tools/cortex-emu/wasm/dist/cortex_emu.wasm \
  --verify-all
```

Look for `"outcome": "match"`. The fixture covers 41 ordered observations, including ADC status before conversion (`0x00`), at completion (`0x12`), and after reading the data register (`0x10`). The replay supplies the recorded ADC code as input, so this example tests register behavior.

To run **firmware** in the emulator, follow the [baseline-versus-candidate walkthrough](docs/characterization.md#offline-baseline-versus-candidate-elf). It includes two buildable ELFs, a scenario with defined inputs and expected outputs, and a CLI suitable for CI.

## Local Git checks

Install Node 22, CMake, Ninja, a native C compiler, Clang/LLD, Arm GNU with
newlib, and Pico SDK 2.2.0 with TinyUSB initialized. Put `arm-none-eabi-gcc`
and `arm-none-eabi-objdump` on the Git client's `PATH`. From a fresh clone,
initialize `tools/cortex-emu`, set `PICO_SDK_PATH` to your local SDK checkout,
and run `node scripts/git-checks.cjs install` at the repository root. For an
offline firmware build, set `PICOTOOL_FETCH_FROM_GIT_PATH` to the directory
containing a preinstalled `picotool` package before setup. Set these local
paths to values that also work outside the repository. Setup preserves and
chains existing `commit-msg` and `pre-push` hooks. Rerun it after relocating the
clone or changing its Node or SDK installation.

Install the emulator's hooks separately, including in the submodule if you
push from there. Its README lists its formatter prerequisite and setup command.

An ordinary Git push lists outgoing commits, checks their messages and added
text for workstation paths, then runs `node scripts/ci.cjs` in a temporary
checkout of each outgoing tip. The snapshot checks out the recorded emulator
revision, using the local submodule object store when possible. This does not
publish that revision: push the emulator commit first so hosted CI can fetch it.
The local gates are native CTest and emulator WASM tests, the host SDK and
browser build and tests, and the RP2350A firmware build. Use
`node scripts/ci.cjs native`, `host`, or `firmware` to reproduce one hosted job.

The local push hook does not replace the hosted Windows build, clean hosted
toolchain setup, submodule fetch, or artifact uploads. Set the GitHub ruleset
to require the CI checks `native-and-wasm (ubuntu-latest)`,
`native-and-wasm (windows-latest)`, `host`, and `rp2350a` on protected branches.
Require pull requests as well if direct pushes must not bypass hosted CI.

## Hardware coverage

<!-- hardware-coverage:start -->

**19 device profiles across 4 architectures** · [Coverage specification](docs/hardware-coverage.md) · [Unified inventory](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/unified-support-matrix.json) · [Native debug protocol coverage](docs/probe-coverage-report.md#native-debug-protocols)

Fractions count applicable inventory entries marked `implemented` or `verified`. Peripheral gaps count partial or unimplemented entries, including virtual interfaces with limited coverage. RISC-V CPU features count configured extensions. Xtensa CPU features count applicable instruction groups.

**Native C** and **WASM** link to offline scope. **Core cases** exercise the processor model. **Profile checks** exercise device selection and inventory. **Device cases** exercise target behavior. **Silicon agreement** links to physical observations. A dash marks an unlisted inventory or evidence link.

| Target | Architecture | Core | CPU features | Peripherals | AF routes | Peripheral gaps | Native C | WASM | Silicon agreement | Model timing |
| --- | --- | --- | ---: | ---: | ---: | ---: | --- | --- | --- | --- |
| [STM32C011F6](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/mcu-matrix.json) | cortex-m | M0+ | 7/7 | 20/24 | 9/19 | 4 | [Device cases](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/offline-test-report.md#stm32c011-native-c) | [Device cases](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/offline-test-report.md#stm32c011-wasm) | [Recorded cases](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/README.md#recorded-cortex-m-calibration) | silicon-calibrated-recorded |
| [STM32F103C8](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/mcu-matrix.json) | cortex-m | M3 | 6/7 | 18/30 | 18/24 | 12 | [Device cases](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/offline-test-report.md#stm32f103c8-native-c) | [Device cases](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/offline-test-report.md#stm32f103c8-wasm) | [Recorded cases](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/docs/stm32f103-timing.md) | partial-silicon-calibration |
| [STM32F401RC](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/mcu-matrix.json) | cortex-m | M4 | 4/7 | 5/37 | 1/14 | 32 | [Device cases](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/offline-test-report.md#stm32f401rc-native-c) | [Device cases](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/offline-test-report.md#stm32f401rc-wasm) | [Recorded cases](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/docs/stm32f401-timing.md) | partial-silicon-calibration |
| [MM32F0010](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/mcu-matrix.json) | cortex-m | M0 | 4/5 | 12/17 | 24/27 | 5 | [Device cases](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/offline-test-report.md#mm32f0010-native-c) | [Device cases](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/offline-test-report.md#mm32f0010-wasm) | [Recorded cases](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/README.md#recorded-cortex-m-calibration) | silicon-calibrated-recorded |
| [RP2350A](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/mcu-matrix.json) | cortex-m | M33 | 1/7 | 14/27 | 4/12 | 13 | [Device cases](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/offline-test-report.md#rp2350a-native-c) | — | — | datasheet-estimated |
| [STM32H743VIT6](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/mcu-matrix.json) | cortex-m | M7 | 4/7 | 8/34 | 0/12 | 26 | [Device cases](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/offline-test-report.md#stm32h743vit6-native-c) | — | — | datasheet-estimated |
| [STM32H723VGT6](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/mcu-matrix.json) | cortex-m | M7 | 4/7 | 8/31 | 0/10 | 23 | [Device cases](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/offline-test-report.md#stm32h723vgt6-native-c) | — | — | datasheet-estimated |
| [STM32G431CB](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/mcu-matrix.json) | cortex-m | M4 | 4/6 | 7/35 | 0/12 | 28 | [Profile checks](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/offline-test-report.md#stm32g431cb-native-c) | — | — | datasheet-estimated |
| [STM32WB55CG](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/mcu-matrix.json) | cortex-m | M4 | 4/7 | 8/29 | 0/10 | 21 | [Device cases](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/offline-test-report.md#stm32wb55cg-native-c) | — | — | datasheet-estimated |
| [Air105 (MH1903S)](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/mcu-matrix.json) | cortex-m | M4 | 5/7 | 4/31 | 0/22 | 27 | [Device cases](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/offline-test-report.md#air105-native-c) | — | — | datasheet-estimated |
| [STM32N657X0](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/mcu-matrix.json) | cortex-m | M55 | 4/8 | 8/28 | 0/10 | 20 | [Device cases](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/offline-test-report.md#stm32n657x0-native-c) | — | — | datasheet-estimated |
| [Renesas RA8M1 (R7FA8M1AF)](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/mcu-matrix.json) | cortex-m | M85 | 4/9 | 4/29 | 0/11 | 25 | [Device cases](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/offline-test-report.md#ra8m1-native-c) | — | — | datasheet-estimated |
| [N76E003AT20](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/n76e003-matrix.json) | mcs51 | 8051 (1T) | [255 opcode encodings](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/n76e003-matrix.json) | 7/18 · 11 partial | 51/57 | 11 | [Device cases](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/offline-test-report.md#n76e003-native-c) | [Device cases](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/offline-test-report.md#n76e003-wasm) | [Recorded cases](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/n76e003-peripheral-evidence.md) | partial-silicon-calibration |
| [RP2350 (Hazard3)](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/riscv-instructions.json) | riscv32 | Hazard3 | [18 configured extensions](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/riscv-instructions.json) | — | — | — | [Core cases](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/offline-test-report.md#rp2350-rv-native-c) | [Device cases](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/offline-test-report.md#rp2350-rv-wasm) | — | datasheet-estimated |
| [WCH CH32V003](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/ch32v003-matrix.json) | riscv32 | QingKe V2A | [5 configured extensions](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/riscv-instructions.json) | 21/21 | 44/97 | 0 | [Device cases](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/offline-test-report.md#ch32v003-native-c) | [Device cases](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/offline-test-report.md#ch32v003-wasm) | [Partial comparison](https://github.com/Jozo132/cortex-probe/blob/master/evidence/ch32v003/probe-calibration.md) | partial-silicon-calibration |
| [WCH CH32V307VCT6](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/ch32v307-matrix.json) | riscv32 | QingKe V4F | [9 configured extensions](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/riscv-instructions.json) | 15/25 | — | 10 | [Device cases](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/offline-test-report.md#ch32v307vct6-native-c) | [Device cases](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/offline-test-report.md#ch32v307vct6-wasm) | — | datasheet-estimated |
| [Espressif ESP32-C3](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/esp32c3-matrix.json) | riscv32 | RV32IMC | [7 configured extensions](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/riscv-instructions.json) | 20/29 | — | 9 | [Device cases](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/offline-test-report.md#esp32c3-native-c) | [Device cases](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/offline-test-report.md#esp32c3-wasm) | — | datasheet-estimated |
| [Espressif ESP8266EX](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/esp8266-matrix.json) | xtensa | LX106 | [5/8 instruction groups](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/xtensa-instructions.json) | 4/10 | — | 6 | [Core cases](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/offline-test-report.md#esp8266-native-c) | [Device cases](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/offline-test-report.md#esp8266-wasm) | [Recorded cases](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/docs/esp8266-iq-estimator.md#silicon-evidence) | datasheet-estimated |
| [Espressif ESP32 (Original)](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/esp32-matrix.json) | xtensa | LX6 | [13/13 instruction groups](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/xtensa-instructions.json) | 9/11 | — | 2 | [Core cases](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/offline-test-report.md#esp32-native-c) | [Device cases](https://github.com/Jozo132/cortex-emu/blob/fadb22ff69aa878b8ad0e80bb68f64307acb0585/coverage/offline-test-report.md#esp32-wasm) | — | datasheet-estimated |

<details>
<summary>Verified Cortex-M peripheral groups</summary>

Each fraction counts entries marked `verified`. A dot means the group has no listed entries. Serial includes UART, USART, SCI, SPI and I²C.

| Target | GPIO | Timer | Serial | Analog | DMA | CRC |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| STM32C011F6 | 4/4 | 5/5 | 1/3 | 1/1 | 2/2 | 1/1 |
| STM32F103C8 | 3/4 | 4/4 | 3/7 | 1/2 | 1/1 | 0/1 |
| STM32F401RC | 1/5 | 1/8 | 0/10 | 0/1 | 0/2 | 1/1 |
| MM32F0010 | 2/2 | 3/3 | 0/4 | 1/1 | · | 1/1 |
| RP2350A | 0/2 | 0/3 | 0/6 | 0/1 | 0/1 | · |
| STM32H743VIT6 | 0/5 | 0/6 | 0/6 | 0/1 | 0/2 | 0/1 |
| STM32H723VGT6 | 0/5 | 0/5 | 0/4 | 0/1 | 0/1 | 0/1 |
| STM32G431CB | 0/3 | 0/7 | 0/8 | 0/2 | 0/2 | 0/1 |
| STM32WB55CG | 0/4 | 0/4 | 0/4 | 0/1 | 0/2 | 0/1 |
| Air105 (MH1903S) | 0/1 | 0/1 | 0/11 | 0/2 | 0/1 | 0/1 |
| STM32N657X0 | 0/5 | 0/3 | 0/4 | 0/1 | 0/2 | 0/1 |
| Renesas RA8M1 (R7FA8M1AF) | 0/1 | 0/4 | 0/6 | 0/3 | 0/1 | 0/1 |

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

### Profile A bench details

**37 of the 43 routes in the Profile A matrix have matched silicon observations in emulator replay.** The GPIO and alternate-function campaign covers 36 routes, and the separate ADC campaign adds one. Two I²C routes are inconclusive and four entries are blocked by wiring or debug access. These counts describe the connected bench; they are not a percentage of the entire STM32F103. [Route matrix](host/targets/profile-a-gpio-af-matrix.json) · [Coverage by route](docs/profile-a-gpio-af-20261205.md)

| Area | Verified on Profile A | Current limits |
| --- | --- | --- |
| GPIO and interrupts | Digital input/output behavior, configuration locking, EXTI routing, and software-triggered interrupts | A released open-drain pin without an external pull-up has an indeterminate logic level. |
| Timers | PWM/output-compare timing on 16 routes, input capture on 14 routes, TIM2 external clock, and TIM1 break input | Timing results apply to the measured routes and settings. Some TIM2 remaps use debug pins. |
| Serial interfaces | USART1 default and remapped RX, selected USART2 clock and flow-control signals, and SPI1 master and slave transfers | Both I²C1 routes need external pull-ups for transaction qualification. The SPI1 remap and CAN1 are blocked on this fixture. |
| ADC and DMA | Software-triggered conversion, timer-triggered ADC scans into DMA, memory copies, and DMA channel reuse | Memory-to-memory timing is calibrated for a measured 8 MHz SRAM workload. Peripheral DMA service time, analog accuracy, and the internal reference voltage remain open. |
| Debug and capture | SWD programming and debugging, physical JTAG chain discovery, and RP2350 digital capture | JTAG verification covers TAP identification and return to SWD. Physical boundary-cell pin mapping and Arm core debugging over JTAG remain open. |

## Using the physical probe

The probe exposes three USB functions:

| Interface | Purpose |
| --- | --- |
| Master CDC | Control the probe, query capabilities, run experiments, and retrieve captures through the CLI or SDK. |
| Tunnel CDC | Exercise a separate serial data path using the implemented software loopback. |
| CMSIS-DAP v2 | Connect standard SWD tools such as OpenOCD and GDB. |
| WCH SWIO | First-party CH32V003 flashing and GDB over Master CDC. Ardulink and minichlink remain available. [WCH fixture and commands](docs/hardware-testing-runbook.md#ch32v003f4p6-quick-start) |

With the probe firmware already installed, you can inspect a connected probe from Linux:

```sh
npm --prefix host ci
node host/cli/cortex-probe.js list
node host/cli/cortex-probe.js --serial YOUR_PROBE_SERIAL info
node host/cli/cortex-probe.js --serial YOUR_PROBE_SERIAL capabilities
```

Use the default `blackpill-connected` firmware to switch fixtures at runtime. Apply the wiring and debugger policy with `cortex-probe --serial YOUR_PROBE_SERIAL fixture POLICY.json`. Changes persist across reboots. The legacy `blackpill-bluepill-profile-a` profile remains available for the fixed Blue Pill harness. Check the [pinout and electrical limits](docs/architecture.md) before configuring a physical experiment.

## Developer resources

| Task | Start here |
| --- | --- |
| Integrate the probe into a tool | [Host SDK](host/src/index.js) · [Master protocol](docs/protocol.md) |
| Plan logical Module I/O and review current routing limits | [Universal I/O routing status](docs/io-routing.md) · [Module SDK and rebind limits](docs/modules.md) |
| Build and replace a passive SRAM module | [Native Macro Programs](docs/macro-programs.md) |
| Write a firmware regression | [ELF comparison walkthrough](docs/characterization.md#offline-baseline-versus-candidate-elf) · [Timer and DMA examples](docs/characterization.md#timer-and-dma-firmware-cases) |
| Add a target or experiment | [Target profiles](host/targets/) · [Target firmware](targets/) · [Shared ADC experiment](docs/characterization.md#shared-adc1-experiment) |
| Resolve package pins and compatible remaps offline | [Optional pinout tools](docs/pinout.md) |
| Run a seeded hardware campaign or reproduce one case | [GPIO and alternate-function campaign](docs/profile-a-gpio-af-20261205.md#copyable-commands) |
| Discover or replay a JTAG chain | [JTAG discovery guide](docs/jtag-auto-discovery.md) |
| Set up the connected bench | [Architecture and wiring](docs/architecture.md) · [Installation and bench checklist](docs/roadmap.md) |

[MIT license](LICENSE)
