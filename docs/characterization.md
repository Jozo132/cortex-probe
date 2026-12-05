# Profile A Runtime Milestone

Run the installed platform with `node host/cli/cortex-probe.js --serial SERIAL characterize --suite all --evidence build/characterization.json`. Individual suites are `gpio`, `exti`, `timers`, `uart`, `spi`, `adc`, `dma`, `cpu`, and `system`. GPIO accepts `--direction forward|reverse|both`; `--seed` and `--repeat` control deterministic stimulus and repeated runs. `all` reports I2C as unsupported. Keep other SWD/DAP clients disconnected for the duration.

See the [2026-12-05 physical bench milestone](profile-a-bench-20261205.md) for the fresh exact-image baseline, SRAM DMA/TIM2 campaign, flash timings, and remaining gaps.

The [compressed physical fixture](../evidence/stm32f103/characterization-profile-a-20261204.json.gz) holds the exact target image, initial modes, stimuli, and observations from the complete run. It records both GPIO directions (16 lines and 292 bus patterns each), 48 external EXTI edge/port cases, 48 PWM cases on TIM1-TIM4 CH1, 64 USART cases, 48 SPI1 slave RX cases, 62 ADC endpoint/VREFINT cases, 84 DMA memory copies, 428 Cortex-M3 ALU operands, and 32 TIM3/ADC1/DMA1 interactions. Repeated samples within a case are not counted as coverage. Decode with `gzip -dc`. The ALU replay compares all recorded result and flag words under the STM32F103 profile; the F103 lock regression uses a separate silicon register vector (`CRL 0x44444444`, attempted `0x44444488`, observed `0x44444484`, lock clears on reset).

The setup uses verified input modes and break-before-make handoffs. Reverse drive requires fresh SWD readback of hardware-locked STM32 receivers; its unlocked-receiver negative case is in the fixture. The probe preloads output levels, uses 2 mA slow slew, and limits drive to 8 ms with a 20 ms watchdog fallback. Target commands limit drive to 20 ms with an independent watchdog fallback. Watchdog forced-stall release has not been measured on silicon. The 467-481 ohm operator-reported series paths do not make a bus-wide conflict acceptable: at 3.3 V, a theoretical short across all 16 minimum resistors would be about 113 mA, excluding pad impedance. No contention was intentionally induced. Neither GPIO timing nor ADC applied levels were calibrated.

The [ADC extension fixture](../evidence/stm32f103/characterization-profile-a-adc-extension-20261204.json.gz) adds 90 external endpoint cases. The full sweep covers nine channels on both ADCs, with all eight sample-time codes (144 external endpoint cases), plus eight VREFINT cases. Two physical runs each completed 566 frames without reflashing either MCU between runs, ending with both sides idle. They processed 23.89 and 23.88 distinct frames per second, with 73,617 and 73,609 SWD transfers respectively. These are repeatability and throughput results, not additional unique coverage.

With Node available, the native test configuration replays the embedded, SHA-256-verified firmware images without a local Wicro build. The original fixture requires 468 matches and eight inconclusive VREFINT cases out of 476 frames; the extension requires all 90 cases to match. The full-run replays produced 558 matches and eight inconclusive VREFINT cases per run. External ADC comparisons use endpoint behavior, not absolute voltage or analog accuracy. VREFINT has no independent virtual reference.

The I2C1 PB6/PB7 pull-up qualification checked idle-high and separately driven-low/released levels. It did not test I2C transactions or measure rise time. Remaining coverage includes forced-stall and link-loss release, the exhaustive GPIO sweep, general experiment upload/execution, EXTI priorities and simultaneous inputs, timer capture/encoder and other timer modes, UART full duplex and Tunnel VCP, SPI transmit/master, and broader ADC, DMA, CPU and system interaction modes.

The archived run completed 476 frames with 57,883 successful SWD transfers, no SWD errors, retries or recoveries, and both sides returned to passive inputs. Earlier iterations caught a cross-port waveform alignment error, a flash erase verification failure while a previous image had armed the IWDG (recovered after idle reset and verified programming), and a DMA channel reuse failure (fixed by disabling the channel before clearing its configuration). Superseded raw runs stay under the ignored build directory.

## Asynchronous Stimulus

Run `characterize --suite async` on the verified Profile A series-resistor harness. Probe build `0ae982081fbbb64fb08beade` was installed by serial with flash readback and both CDC functions verified. The STM32 image was unchanged (SHA-256 `9f6693551c9402a870e25bb608e7eb7c26ee9b3343057d23c924d1ed8dd75375`).

| Mask | Configured dwell (us), repeated twice | Interior dwell observed (us), 200 kHz capture |
| --- | --- | --- |
| `0001` | 400, 1200, 800, 1600 | 1200, 800, 1600, 400, 1200, 800 |
| `003f` | 400, 1200, 800, 1600 | 1200, 800, 1600, 400, 1200, 800 |
| `ffff` | 400, 1200, 800, 1600 | 1200, 800, 1600, 400, 1200, 800 |

Values alternated between zero and the mask. Finite capture, Master status, and local SWD counter reads overlapped the active jobs; SWD bus transfers were rejected. Explicit cancellation and cooperative lease expiry both interrupted active single-channel jobs. GPIO register readback was passive after cleanup and later jobs could acquire the resources again. First and last dwell, physical high impedance, and forced watchdog release were not measured. Do not infer oscilloscope accuracy from the 5 us capture interval.

Two unchanged `--suite all` passes completed 566 frames each without reflashing between runs (23.87 and 23.90 frames/s; 73,601 SWD transfers each). Fresh exact-image replay of each pass produced 558 matches and eight inconclusive VREFINT cases, with no mismatches. The asynchronous timing and recovery observations concern the RP2350 probe and are not replayed by the STM32 emulator.

## Continuous Capture Investigation

Probe build `128b8bd9ebc37234b083d41e` stopped answering Master requests during passive streaming at 10 kHz, width 16, mask 1. The installer ELF, map, UF2, configuration, source diff, and SDK revision `a1438dff1d38bd9c65dbd693f0e5db4b9ae91779` are retained locally under `build/evidence-archive/stream-lockup-128b8bd9ebc37234b083d41e/`. The matching application UF2 SHA-256 is `07fd1eb21bc06525d44540827251ef8f61cefccbaf3ff59b53fe13159e585557`.

The `probe_capture_sim` CTest compiles the production capture and dispatcher code against a deterministic SDK shim. With the archived header, AddressSanitizer reports a write past the reply object on the first full stream read: the payload is 516 bytes and the original reply storage is 258 bytes. With protocol-sized reply storage, the native scenario passes eight ordered blocks, host-stall overrun, restart, cancellation, injected RX stall, and lease expiry. Master keeps the larger reply in static storage rather than stacking it with the encoder's scratch buffer.

| Validation layer | Status |
| --- | --- |
| Native capture/dispatch with ASan and UBSan | Original overflow reproduced; corrected scenario passes |
| Connected Profile A firmware build | Corrected image compiles; not deployed |
| Original RP2350 firmware binary in Cortex-emu | Exact first-block fault reproduced; see [archive replay](rp2350-streaming.md) |
| Corrected exact-binary virtual USB/PIO/DMA | Ordered blocks, paced IN, 80 ms IN stall, overflow, and restart passed |
| Corrected physical streaming | Passed on connected Profile A; see below |
| System watchdog recovery | Exact Profile A ELF passed virtual core 0 and core 1 stall recovery and capture restart after an explicit virtual power cycle; not verified on hardware |

Do not deploy experimental streaming builds before native and binary simulation gates pass. If Master remains unresponsive, use the physical ROM BOOTSEL procedure and the retained verified connected-profile image `0ae982081fbbb64fb08beade`; never restore the legacy standalone backup with the target attached.

Probe `06CA3118C2203560` was responsive after the earlier lockup and accepted software BOOTSEL. ROM verified RP2350 A2, QFN60, 4 MiB flash, and the expected chip ID. A complete flash backup was verified before RP2350-only installation; the sector-preserving write also passed readback. The installed simulation-verified Profile A build `27daef79898597979a16d3a5` reported 26 checked GPIOs as passive inputs with no pulls. The `last-known-good` alias still identifies the failing archive; use the explicitly versioned and hash-checked connected recovery image instead.

The original passive settings (10 kHz, width 16, mask 1) returned the first 512-byte block and kept Master responsive. The [passive bench runner](../host/cli/capture-stream-check.js) verified sequence continuity and rollover at widths 1, 2, 4, 8, and 16. Seven blocks followed by an 80 ms host-consumption stall reported one overrun, after which cancellation, restart at sequence zero, and INFO worked. Linux host pacing does not prove that the controller withheld physical IN tokens; that condition was exercised in the virtual USB regression.

At width 16, two-second runs at 25, 50, 100, and 200 kHz delivered approximately 50, 100, 200, and 400 kB/s packed, respectively. The 200 kHz run received 1,562 ordered blocks and 98 overlapping INFO replies (worst measured latency 0.62 ms), with no reported overrun. Firmware allocates two 512-byte DMA blocks; no instrument measured occupancy high-water marks or the exact dropped-sample count after overflow. The original passive failure did not recur on this tested setup.

Two subsequent full characterization passes completed 566 frames each without reflashing either MCU between runs (23.39 and 23.38 frames/s). Fresh differential replay produced 558 matches, eight inconclusive VREFINT cases, and no mismatches per pass. The STM32 observer image was not rewritten. Raw reports and flash backup remain outside Git.

### Experimental System Watchdog

`PROBE_SYSTEM_WATCHDOG` defaults to OFF. The experiment only feeds after a completed foreground pass and a fresh worker acknowledgment. An active stimulus retains its existing 20 ms drive watchdog and cannot renew the system progress deadline. A system watchdog reboot keeps external operations disabled and reports the retained reset reason and last progress stage through Master command `0x000a` (reason and stage as little-endian 32-bit values, then a one-byte recovery flag). Stage values are 1 boot, 2 USB, 3 capture, 4 Master, 5 worker, and 6 stimulus drive. Recovery blocks experiments and DAP while keeping read-only Master identification and BOOTSEL available.

Native tests verify recovery authorization, watchdog countdown and pause, timeout and forced reset causes, scratch retention, and GPIO output-enable reset. The exact watchdog-enabled `blackpill-bluepill-profile-a` ELF (`watchdog-experiment`) had SHA-256 `bd494fe557b6c0865d7b64ba75259973fa06e771856579e87236b1d8d30318b5`. The virtual runs used A2 ROM and the pinned Cortex-emu revision `6d2d9b6472c7923b6311823cb62888c956831968`. The configured system watchdog timeout was 1,000 ms.

The image survived paced USB IN, 80 ms of IN starvation with overflow and stream restart, and 1.1 seconds of virtual idle without reset. The emulated watchdog countdown expired in each independent core-stall run during continuous capture. For both cores, the last firmware `WATCHDOG_LOAD` write was observed 149,999,920 shared clock cycles before reset (approximately 1.000000 s at 150 MHz); the last pre-reset timer sample was 1,000,000 virtual microseconds after the reload sample. Both reboots re-enumerated USB and reported the timer cause and retained stage (4 after the core 0 stall, 2 after the core 1 stall). The stage identifies the last recorded activity, not the stalled core.

Post-reboot GPIO register readback through the normal Master SDK showed passive configuration on all 26 checked pins (GP0-28 except GP23-25): SIO, input enabled, output disabled, and no pulls. Recovery denied new capture and continued to answer INFO. To exit recovery, the runner explicitly power-cycled the virtual probe with the same ELF, re-enumerated USB, and confirmed that recovery status cleared. In each fresh session, the normal Master SDK read ordered capture blocks 0-3 and received INFO after canceling capture.

The [RP2350 watchdog model](https://datasheets.raspberrypi.com/rp2350/rp2350-datasheet.pdf) covers the SDK whole-chip selection, not arbitrary partial PSM resets or software warm reset. The virtual power cycle is not an in-band Master command. The broader fault matrix and physical release and recovery remain unverified. The experiment has not been installed on either MCU.

## Earlier STM32F103 Characterization

These observations are from one connected Profile A assembly, not a population study. The target reports DP ID `1ba01477`, MEM-AP ID `14770011`, CPUID `411fc231`, DBGMCU ID `20036410` and UID `0037001f3034310842313039`. Its flash-size word reports 128 KiB although the board is nominally an STM32F103C8 (64 KiB); this does not establish device authenticity or usable capacity beyond the tested region.

The probe and target share 3.3 V; there is no isolation, voltage sensing or independent target power cycle. Never restore or boot the legacy probe backup with the target attached. No data pin was driven in these experiments. The operator reports no external data-pin bias and no shorts, with 467-481 ohm series resistance. RP2350 A2 input leakage makes undriven inputs unsuitable for cross-channel assertions. Individual active-drive tests may check only the driven channel; full-bus patterns can define the other levels by driving them, after verified handoff and bounded output. Software cannot prove absence of electrical shorts.

## Physical evidence

### 470-ohm series harness

The [session metadata](../evidence/stm32f103/profile-a-series470-20261204.json) records one 470-ohm series resistor on each of the 21 signal connections, with direct power and ground. The first sweep passed 400/400 reads, but two independent identity snapshots and a repeat sweep then failed with bad SWD acknowledgements. Slowing the nominal clock did not recover that session. These failures preceded the firmware fix and do not establish that the resistors caused them.

The SWD GPIO backend now uses 64-clock reset bursts, eight clocks with SWDIO low before stopping a transaction, and parks SWCLK low before releasing the pins. After that change, three independent Master sweeps passed 1,200/1,200 samples at 1, 2, 5, 10 and 20 us minimum half-periods, with no mismatches or recoveries. A separate sweep after GDB released SWD passed another 400/400 samples across the same settings. These are functional results, not measured edge rates or an electrical timing limit.

The running-state register snapshot, TIM1-TIM4 internal counters, ADC1 VREFINT conversions and software-triggered EXTI0-10 passed on this harness. Timer channels and interrupts remained disabled; gates were restored and observer acknowledgements confirmed. Software-triggered EXTI checks internal pending bits, not GPIO edges or ISR delivery. All 16 data pins were checked as inputs at both ends; there was no driven pin walk, walking-bit or randomized bus test. External tests still need exclusive driver ownership, independent output timeouts, and receiver-side measurements before assigning a timing limit.

### Debugger bench results

Connected Profile A supports exclusive SWD access through either Master or CMSIS-DAP v2. On the STM32F103, OpenOCD 0.12.0 and GDB verified attach, halt/resume, software reset-and-halt, core register access, reversible SRAM writes, single-step, hardware breakpoints and watchpoints, detach, and reconnect. Opening and closing Master CDC during debugging did not interrupt GDB. The observer was independently confirmed running after explicit resume and detach. The probe install and its 8 native and 28 host tests passed; the [OpenOCD launch commands](../README.md#debug-with-openocd-and-gdb) reproduce the setup.

An attached GDB session remained usable after at least 46 seconds idle; halt and CPUID read succeeded. After an abrupt GDB client termination, another GDB client reattached through the same OpenOCD server. Master completed a subsequent 400-sample SWD sweep without mismatch or recovery. OpenOCD also erased and rewrote the original first 4 KiB flash sector after two matching backups, verified all 4096 bytes, reset the target, and confirmed the observer and reversible SRAM test still ran. This was an OpenOCD flash command, not GDB `load`; it does not validate all flash regions. See the [compact bench record](../evidence/stm32f103/internal-debug-series470-20261204.json). Physical NRST drive, JTAG and SWO are not implemented. Standalone firmware offers DAP identification only.

### Earlier harness results

| Area | Evidence | Scope and limitations |
| --- | --- | --- |
| SWD | Archived sweep and WAIT attribution (see Evidence retention) | At 1, 2, 5, 10 and 20 us minimum half-periods, 20 repetitions of four sample types produced no failed or mismatched samples, bad ACKs, FAULTs, parity errors or recoveries. Each setting recorded 101 WAIT attempts. A separate three-repeat run observed no WAITs on DP-ID samples and consistent WAITs on memory-read samples. This does not identify the precise AP transaction or prove a timing limit. |
| Registers | [Verified snapshot](../evidence/stm32f103/register-snapshot-verified-20261204.json) | 41 running-state registers, three reads each, all stable in this capture; includes 134 WAITs. GPIO IDR samples do not demonstrate wiring or bias. These are not independently measured reset values. |
| CPU | [Verified CPU fixture](../evidence/stm32f103/cpu-basic-verified-20261204.json) | Two identical captures of 15 instruction-result words. Scratch SRAM and core registers were restored and read back; observer liveness was confirmed by a new mailbox acknowledgement. |
| SRAM | [Verified patterns](../evidence/stm32f103/sram-patterns-verified-20261204.json) | Eight data and address patterns on 64 bytes of linked-unused SRAM, restored and verified afterward. No retention, timing or full-memory coverage. |
| TIM2 | [Internal counter](../evidence/stm32f103/tim2-internal-verified-20261204.json) | With channels and interrupts disabled, the counter advanced, status became `0x1f`, stopped reads agreed, and status cleared to zero. TIM2 was reset before and after the test; prior dormant TIM2 state is not restored. RCC gate state and observer liveness were verified afterward. No output, frequency or timing claim. |
| ADC1 | [Internal reference](../evidence/stm32f103/adc-vrefint-verified-20261204.json) | Ten regular software-triggered channel 17 conversions returned raw code 1501; EOC was initially clear, then set on conversion and cleared on DR read. ADC1 was reset before and after, its prior dormant state is not restored, and its RCC gate and observer liveness were verified afterward. No voltage, accuracy or external input claim; injected conversions were not used. |

Software half-periods are minimum delays, not independently measured SWCLK frequencies; host wall-clock throughput includes USB, software and retries. The WAIT-attribution mode adds statistics requests to each sample and its elapsed times are not directly comparable to the original sweep.

## CPU differential replay

The captured SRAM probe was assembled with `arm-none-eabi-gcc (15:13.2.rel1-2) 13.2.1 20231009` using:

```sh
arm-none-eabi-gcc -mcpu=cortex-m3 -mthumb -nostdlib -Wl,-Ttext=0x20000100 -Wl,-e,probe_start targets/stm32f103c8/experiments/cpu-basic.S -o build/cpu-basic.elf
arm-none-eabi-objcopy -O binary build/cpu-basic.elf build/cpu-basic.bin
```

The binary SHA-256 is `b909df9211c92a3385ebef75eb47861025781e8db0a564b85e8234afd7485f37`; exact binary bytes are embedded in the physical fixture. The native tests build the pinned Cortex-emu source automatically. Set `PROBE_PINOUT_OBSERVER_IMAGE` and `PROBE_CPU_BASIC_IMAGE` to enable the respective image-based tests. CMake configuration rejects a different CPU binary; the CPU test compares all 15 result words against silicon, and the default TIM2 test compares functional status and stop behavior, not elapsed time.

The original CPU replay exposed an emulator bug: `MRS APSR` included the Thumb execution-state bit. After correction, all 15 measured words match. This covers only the instructions and initial state in the fixture, not the complete Cortex-M3 architecture. The observer v1 image is fixed to SHA-256 `27efa14333d33af227636d0f268a8b624d9a34fa9ebf65c614a1a50a7abcbc4c`; its linked mailbox ends at `0x20000018` and stack top is `0x20005000`. Scratch addresses are unused by that exact image but are not allocator-reserved. Capture runners verify the exact observer and selected target before use.

### Runtime MCU profiles

The ADC differential test and the existing observer replay select the emulator's runtime F103 profile. ADC1 inherits its handler from the family map. The original software-trigger expectations are unchanged: before trigger SR `0x00`, after conversion `0x12`, and after DR read `0x10`. The original Profile A replay retains 468 matches and eight inconclusive VREFINT cases; the ADC extension retains 90 matches. The generic M3 ADC path is unchanged. Input codes are supplied to the emulator, not predicted.

The verified Cortex-emu pin is `f7fc91cb4f0b488256982b34b24c8a6e1d3522a6`. The single WASM build used for runtime profile, ADC1 and RP2350 watchdog checks had SHA-256 `863ec19475af0a5cb85f6ad5a84bbe713c832c0c4a4e23ce0eb79279b5e60e00`. Two runtime device profiles loaded against that artifact: one inherited its family's handlers, and the other overrode one handler while retaining unrelated defaults. The regression also checks added, replaced and disabled instances, unowned accesses, zero-valued reads, reset, IRQ routing and instance isolation.

The [runtime profile API and example](../tools/cortex-emu/README.md#runtime-family-and-device-profiles) describe the extension limits. Other F103 windows used by replay retain explicit legacy compatibility, not fully independent peripheral lifecycles. This milestone does not add ADC analog accuracy, full ADC trigger or IRQ coverage, or new physical validation.

### Shared ADC1 experiment

The ADC capture suite runs the shared software-trigger status check before its existing mailbox sample cases. The definition specifies an idle, reset ADC1, the internal reference, ten software triggers, and ordered status and data observations. The F103 adapter supplies register access, calibration, polling, and cleanup. The CLI and recorded mailbox frame format are unchanged. The definition accepts a backend, not a firmware path; a downstream runner can supply its own target or emulator transport. Existing mailbox calibration replay still verifies the exact embedded observer image before execution.

Replay the unchanged [ADC1 status fixture](../evidence/stm32f103/adc-vrefint-verified-20261204.json) using the pinned WASM build:

```sh
node host/cli/replay-characterization.js evidence/stm32f103/adc-vrefint-verified-20261204.json tools/cortex-emu/wasm/dist/cortex_emu.wasm --verify-all
```

The register replay matched all 41 ordered observations, including `0x00 -> 0x12 -> 0x10`, using the fixture's recorded code as emulator input. It does not execute the observer image or independently validate voltage. Separately, an offline SWD transcript stub exercised the physical adapter's setup, calibration, conversion polling, data read, and RCC restoration. No new silicon capture was made. An incorrect status or event order reports the first divergence; a missing capability reports unsupported. The eight VREFINT mailbox cases remain inconclusive without an independent analog reference.

### Offline baseline versus candidate ELF

`adc1-publication-v1` is a synthetic firmware regression, not a silicon capture. Its expectation is fixed before either ELF runs: boot marker `1`, published internal-reference code `1501`, and conversion count `1`. The profile supplies distinct modeled codes for temperature (`701`) and internal reference (`1501`). The baseline selects the temperature channel by mistake; the candidate selects the reference. Both ELFs configure and trigger ADC1, wait for EOC, read the conversion, and publish to SRAM. The harness reads only the application's completion word, validity mask, and published values, never the ADC data or status registers.

From the repository root, with the pinned WASM artifact, Node.js, and `arm-none-eabi-gcc` available:

```sh
mkdir -p build/adc1-regression
src=targets/stm32f103c8/experiments/adc1-publication
arm-none-eabi-gcc -mcpu=cortex-m3 -mthumb -Os -ffreestanding -nostdlib -Wl,--build-id=none -T "$src.ld" -DADC1_BASELINE "$src.c" -o build/adc1-regression/baseline.elf
arm-none-eabi-gcc -mcpu=cortex-m3 -mthumb -Os -ffreestanding -nostdlib -Wl,--build-id=none -T "$src.ld" "$src.c" -o build/adc1-regression/candidate.elf
node host/cli/compare-firmware.js build/adc1-regression/baseline.elf build/adc1-regression/candidate.elf stm32f103c8 adc1-publication-v1
```

Each run gets a fresh WASM instance, the same reset profile and inputs, and a 50,000-cycle budget. The pinned loader validates ELF32 ARM flash segments in generic memory; the harness transfers the resulting flash words to the runtime device profile before reset. Supply flash-linked firmware with a reset vector and the scenario's publication ABI. No ELF entry point, symbol lookup, or host peripheral writes drive the experiment.

The command emits one JSON line with image and WASM SHA-256 hashes, profile and scenario IDs, verdicts, observations, and the first unexpected difference against the fixed expectation (candidate mismatch first, then baseline mismatch). Each image retains its own diagnostic. It automatically repeats the baseline in a fresh instance as a determinism control. The synthetic baseline fails at `published-sample` (`701` vs. `1501`), the candidate passes, the boot marker and conversion count match, and the control passes.

Exit `0` means the candidate meets the expectation and the baseline control agrees, even if the baseline itself fails the expectation. Exit `1` means a candidate mismatch or nondeterministic baseline; exit `2` means an incomplete run (including timeout, unsupported capabilities, or a missing observation) or a CLI/input error. Incomplete runs never pass. This modeled-input regression is separate from exact-image silicon calibration and the 41-observation register replay; it does not validate analog accuracy.

### Timer and DMA firmware cases

Build the three synthetic pairs from the repository root. The firmware owns each peripheral operation; the runner reads the published SRAM results without touching peripheral state.

```sh
mkdir -p build/firmware-regressions
build_pair() {
	local name=$1 core=$2 source=$3 baseline_define=$4
	arm-none-eabi-gcc -mcpu="$core" -mthumb -Os -ffreestanding -nostdlib -Wl,--build-id=none -T "$source.ld" -D"$baseline_define" "$source.c" -o "build/firmware-regressions/$name-baseline.elf" &&
	arm-none-eabi-gcc -mcpu="$core" -mthumb -Os -ffreestanding -nostdlib -Wl,--build-id=none -T "$source.ld" "$source.c" -o "build/firmware-regressions/$name-candidate.elf"
}
build_pair tim2 cortex-m3 targets/stm32f103c8/experiments/timer-start-stop TIM2_BASELINE
build_pair dma cortex-m3 targets/stm32f103c8/experiments/dma-channel-reuse DMA_CHANNEL_REUSE_BASELINE
build_pair tim3 cortex-m0plus targets/stm32c011/experiments/timer-start-stop STM32C011_BASELINE
node host/cli/compare-firmware.js build/firmware-regressions/tim2-baseline.elf build/firmware-regressions/tim2-candidate.elf stm32f103c8 timer-start-stop-v1
node host/cli/compare-firmware.js build/firmware-regressions/dma-baseline.elf build/firmware-regressions/dma-candidate.elf stm32f103c8 dma-channel-reuse-v1
node host/cli/compare-firmware.js build/firmware-regressions/tim3-baseline.elf build/firmware-regressions/tim3-candidate.elf stm32c011 stm32c011-timer-start-stop-v1
node --test host/tests/firmware-verdict.test.js
```

| Case | Expected and observed | Evidence boundary |
| --- | --- | --- |
| F103 TIM2 | Baseline leaves the timer running and first fails `stop-readback`; candidate passes, including advancement and stable stopped reads. | [TIM2 silicon capture](../evidence/stm32f103/tim2-internal-verified-20261204.json) supports the functional checks. The firmware uses a bounded window, not a frequency assertion. |
| F103 DMA1 | Baseline omits the second transfer and first fails `second-destination-0` (`0xcccccccc` vs. `0x13579bdf`); candidate passes both destinations, all buffer guards, and the two-completion count. | [Profile A silicon capture](../evidence/stm32f103/characterization-profile-a-20261204.json.gz) records destination contents and completion for individual memory copies, including channel 1 word transfers. Reusing the channel for the two transfers in one ELF run, the synthetic data words, paired completion count, and buffer guards are offline-only checks. |
| C011 TIM3 | Baseline omits start and first fails `start-readback`; candidate passes the shared timer predicates on the same WASM. | The pinned [C011 timing observations](../tools/cortex-emu/tests/hardware/stm32c011-timing-observations.json) (`0x6200` series) support counter advancement. The [C011 register observations](../tools/cortex-emu/tests/hardware/stm32c011-observations.json) (`0x4005`) support counter readback while stopped. Start/stop readbacks and repeated stopped reads over this firmware's specific window are offline checks; no timing claim. |
| CI verdicts | Identical passing images exit `0`; candidate mismatch exits `1`, including a new sample regression after a boot fix; timeout exits `2`. | Synthetic verdict fixtures exercise the ADC1 CLI and deterministic reruns. They are not silicon evidence. |

All three pairs pass the baseline repeat control. The C011 runtime supports the capabilities needed for this case (`tim3-start-stop` and `sram-mailbox`); a profile missing either returns `unsupported`, lists the missing capability, and exits `2`. This does not claim C011 ADC or DMA coverage. Exact-image silicon calibration and its inconclusive classifications are separate from these comparisons.

## Coverage status

| Surface | Status |
| --- | --- |
| SWD functional transfer and retry accounting | Physical samples captured; no external waveform or voltage measurements |
| CPU instruction subset and TIM1-TIM4 internal counters | Physical observations and focused generic/F103 emulator comparisons; no external timer outputs or timing claims |
| SRAM | Small reversible physical scratch test only |
| ADC1 internal reference | Raw regular-conversion/status observations; explicit F103 single-channel emulator regression passes |
| GPIO pinout and electrical safety | Continuity reported by operator; no external bias and no driven pinout pass claimed |
| GPIO output engine | Bounded synchronous and asynchronous PIO/DMA under the cooperative lease. Physical async capture, USB overlap, cancellation and lease expiry verified; forced watchdog release unmeasured |
| EXTI and reset | EXTI0-10 software-pending checks and GDB software reset verified; no external edge tests or physical reset drive |
| GPIO output, external timing, communication, external ADC inputs and target DMA | Covered for the Profile A cases listed above; instrument timing and applied levels are not calibrated |
| Versioned resident characterization agent and broader experiment framework | Observer v1 and limited runners only; independent target-side leases for pin driving are not implemented |

## Evidence retention

At `eb91bb5`, this repository tracked about 652 kB of uncompressed file contents, including 187 kB of evidence. Retiring two raw SWD traces and five superseded captures removes about 162 kB from the current tree. Four additional series-harness captures (~124 kB) were archived without entering Git. These figures are file sizes, not GitHub's compressed storage. Cortex-emu is a pinned submodule. Build trees, observer binaries, install backups and logs, browser bundles, and `node_modules` are ignored.

| Keep in Git | Archive outside Git or omit from new commits |
| --- | --- |
| Test source, runners, target source and descriptors, and compact fixture inputs. The host test suite reads the [verified CPU fixture](../evidence/stm32f103/cpu-basic-verified-20261204.json) directly. | Superseded non-verified CPU, register, SRAM, TIM2 and ADC captures. They are not test inputs; retain the verified versions and record that they came from the earlier harness. |
| Harness metadata and one compact result per distinct setup or regression: probe/target revision or image hash, wiring, runner options, sample counts, errors and recovery totals. Keep a short record of the intermittent bad-ACK failure as well as the final pass. | Repeated per-sample SWD sweeps, raw USB/GDB logs, waveform dumps, installer reports and firmware backups. Keep important or hard-to-reproduce traces in a checksummed external archive; reference the archive from the summary. |

The seven previously tracked captures remain recoverable from `eb91bb5`; the two SWD trace basenames start with `swd-sweep-` and `swd-wait-attribution-`. All 11 retired captures were also checked against a local compressed archive (`stm32f103-20261204-raw.tar.gz`, SHA-256 `d29738bb54448551194b87764636071631a5856f0de51752e3ef723f4ab1037e`). The archive is not required by tests or published in Git. A normal deletion trims the current tree but does not remove historical blobs from clones; a history rewrite or Git LFS migration is not warranted here.