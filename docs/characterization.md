# STM32F103 characterization

These observations are from one connected Profile A assembly, not a population study. The target reports DP ID `1ba01477`, MEM-AP ID `14770011`, CPUID `411fc231`, DBGMCU ID `20036410` and UID `0037001f3034310842313039`. Its flash-size word reports 128 KiB although the board is nominally an STM32F103C8 (64 KiB); this does not establish device authenticity or usable capacity beyond the tested region.

The probe and target share 3.3 V; there is no isolation, voltage sensing or independent target power cycle. Never restore or boot the legacy probe backup with the target attached. No data pin was driven in these experiments. The observer configures its data pins as inputs, but that is not independent continuity evidence or a stable external bias. RP2350 A2 input leakage makes floating inputs unsuitable for cross-channel assertions. Physical pin walks require independently reviewed continuity and documented stable bias; software cannot prove absence of electrical shorts.

## Physical evidence

| Area | Evidence | Scope and limitations |
| --- | --- | --- |
| SWD | [Sweep](../evidence/stm32f103/swd-sweep-20261204.json), [WAIT attribution](../evidence/stm32f103/swd-wait-attribution-20261204.json) | At 1, 2, 5, 10 and 20 us minimum half-periods, 20 repetitions of four sample types produced no failed or mismatched samples, bad ACKs, FAULTs, parity errors or recoveries. Each setting recorded 101 WAIT attempts. A separate three-repeat run observed no WAITs on DP-ID samples and consistent WAITs on memory-read samples. This does not identify the precise AP transaction or prove a timing limit. |
| Registers | [Verified snapshot](../evidence/stm32f103/register-snapshot-verified-20261204.json) | 41 running-state registers, three reads each, all stable in this capture; includes 134 WAITs. GPIO IDR samples do not demonstrate wiring or bias. These are not independently measured reset values. |
| CPU | [Verified CPU fixture](../evidence/stm32f103/cpu-basic-verified-20261204.json) | Two identical captures of 15 instruction-result words. Scratch SRAM and core registers were restored and read back; observer liveness was confirmed by a new mailbox acknowledgement. |
| SRAM | [Verified patterns](../evidence/stm32f103/sram-patterns-verified-20261204.json) | Eight data and address patterns on 64 bytes of linked-unused SRAM, restored and verified afterward. No retention, timing or full-memory coverage. |
| TIM2 | [Internal counter](../evidence/stm32f103/tim2-internal-verified-20261204.json) | With channels and interrupts disabled, the counter advanced, status became `0x1f`, stopped reads agreed, and status cleared to zero. TIM2 was reset before and after the test; prior dormant TIM2 state is not restored. RCC gate state and observer liveness were verified afterward. No output, frequency or timing claim. |
| ADC1 | [Internal reference](../evidence/stm32f103/adc-vrefint-verified-20261204.json) | Ten regular software-triggered channel 17 conversions returned raw code 1501; EOC was initially clear, then set on conversion and cleared on DR read. ADC1 was reset before and after, its prior dormant state is not restored, and its RCC gate and observer liveness were verified afterward. No voltage, accuracy or external input claim; injected conversions were not used. |

The aborted TIM2 prerequisite check and earlier captures are also retained in the evidence directory. Software half-periods are minimum delays, not independently measured SWCLK frequencies; host wall-clock throughput includes USB, software and retries. The WAIT-attribution mode adds statistics requests to each sample and its elapsed times are not directly comparable to the original sweep.

## CPU differential replay

The captured SRAM probe was assembled with `arm-none-eabi-gcc (15:13.2.rel1-2) 13.2.1 20231009` using:

```sh
arm-none-eabi-gcc -mcpu=cortex-m3 -mthumb -nostdlib -Wl,-Ttext=0x20000100 -Wl,-e,probe_start targets/stm32f103c8/experiments/cpu-basic.S -o build/cpu-basic.elf
arm-none-eabi-objcopy -O binary build/cpu-basic.elf build/cpu-basic.bin
```

The binary SHA-256 is `b909df9211c92a3385ebef75eb47861025781e8db0a564b85e8234afd7485f37`; exact binary bytes are embedded in the physical fixture. Configure the native tests with `PROBE_CORTEX_EMU_INCLUDE`, `PROBE_CORTEX_EMU_LIBRARY`, `PROBE_PINOUT_OBSERVER_IMAGE` and `PROBE_CPU_BASIC_IMAGE` pointing to the existing emulator build, observer image and this binary. CMake configuration rejects a different CPU binary; the CPU test compares all 15 result words against silicon, and the TIM2 test compares functional status and stop behavior, not elapsed time.

The original CPU replay exposed an emulator bug: `MRS APSR` included the Thumb execution-state bit. After correction, all 15 measured words match. This covers only the instructions and initial state in the fixture, not the complete Cortex-M3 architecture. The observer v1 image is fixed to SHA-256 `27efa14333d33af227636d0f268a8b624d9a34fa9ebf65c614a1a50a7abcbc4c`; its linked mailbox ends at `0x20000018` and stack top is `0x20005000`. Scratch addresses are unused by that exact image but are not allocator-reserved. Capture runners verify the exact observer and selected target before use.

The ADC differential executable `build-tests/probe_adc_f103_tests` intentionally exits nonzero with the current generic emulator: before the first trigger, silicon SR was `0x00` and emulator SR was `0x07`; after conversion they were `0x12` and `0x07`, and after DR read `0x10` and `0x05`. Its analog code is supplied to the emulator, not predicted by it. This executable is not registered as a passing CTest: changing the generic M3 ADC behavior breaks an existing compatibility test, and an explicit F103 peripheral profile is not yet implemented.

## Coverage status

| Surface | Status |
| --- | --- |
| SWD functional transfer and retry accounting | Physical samples captured; no external waveform or voltage measurements |
| CPU instruction subset and generic timer behavior | Physical observations and focused emulator comparisons |
| SRAM | Small reversible physical scratch test only |
| ADC1 internal reference | Raw regular-conversion/status observations; generic-emulator status mismatch remains open |
| GPIO pinout and electrical safety | Blocked pending independent continuity review and documented stable bias; no pinout pass claimed |
| GPIO output, EXTI, external timing, communication, external ADC inputs, DMA and reset characterization | Not physically characterized |
| Versioned resident characterization agent and broader experiment framework | Observer v1 and limited runners only; independent target-side leases for pin driving are not implemented |