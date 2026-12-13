# Cortex-probe

Cortex-probe is an open-source hardware-in-the-loop instrument for testing embedded firmware. It uses an RP2350A to apply signals to a target MCU and observe how the firmware responds. Those measurements can be replayed in [Cortex-emu](https://github.com/Jozo132/cortex-emu), so developers can test firmware changes against known hardware behavior before flashing a board.

See [Programmable HIL Modules](docs/modules.md) for the experimental ABI 4 SDK, runtime and hardware evidence.

The current reference bench, **Profile A**, connects an RP2350A Black Pill to an STM32F103C8T6 Blue Pill over 16 digital lines and a debug interface. This repository contains the probe firmware, host SDK and CLI, target-side experiments, and recorded silicon fixtures. Cortex-emu supplies the CPU and peripheral models for offline testing.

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

With the probe firmware already installed, you can inspect a connected probe from Linux:

```sh
npm --prefix host ci
node host/cli/cortex-probe.js list
node host/cli/cortex-probe.js --serial YOUR_PROBE_SERIAL info
node host/cli/cortex-probe.js --serial YOUR_PROBE_SERIAL capabilities
```

Use `blackpill-bluepill-profile-a` for the soldered target harness. Reserve `blackpill-standalone` for a disconnected probe. Profile A shares its 3.3 V rail with the target and has no independent target power switch. Check the [pinout and electrical limits](docs/architecture.md) before configuring a physical experiment.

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