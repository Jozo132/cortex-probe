# STM32F103C8 Characterization Runtime

The runtime starts PA0-PA10, PB0 and PB6-PB9 as floating inputs. It can drive only mapped data pins through bounded commands on a verified Profile A setup. It does not reconfigure PA13-PA15 or PB3, or drive NRST. Do not use the drive commands outside the guarded host runner: SRAM mailbox writes alone do not prove the probe is a receiver.

The six 32-bit words at `0x20000000` are magic `0x4350504f`, protocol version `1`, request, acknowledgement, GPIOA IDR and GPIOB IDR. After checking magic and version, write a new request value different from the acknowledgement, wait for the matching acknowledgement, and read the two snapshots before issuing another request. Start with a nonzero request. Inputs are sampled sequentially, not simultaneously. A snapshot is not independent proof of wiring: compare it with a known, safely applied stimulus and retain the actual target register values. PA13/PA14 debug wiring, PA15, PB3, NRST, ground, supply and shorts need separate verification.

`node host/cli/cortex-probe.js pinout-walk PATH` compares recorded snapshots offline. Its JSON input has `schemaVersion: 1`, `source` (`physical` or `synthetic`), `profile`, and `observations`. Provide one observation for each `D0` through `D15` with `signal`, numeric `probe`, and `low` and `high` objects each containing raw numeric `gpioA` and `gpioB` 16-bit IDR values. Each observation must show its expected target pin low and high respectively, with no change in any other mapped data input. The command reports structural and data-response failures, but neither collects the readings nor proves physical provenance, direction safety, debug/reset wiring or electrical safety; it cannot authorize target operations.

From the Cortex-probe repository root, using the existing local Wicro and Cortex-emu checkouts:

```sh
node ../wicro/packages/wicro/bin/wicro.js build --project=targets/stm32f103c8/pinout-observer --offline --json
cmake -S tests -B build-tests \
	-DPROBE_PINOUT_OBSERVER_IMAGE="$PWD/targets/stm32f103c8/pinout-observer/.wicro/build/firmware.bin"
cmake --build build-tests
ctest --test-dir build-tests --output-on-failure
```

The offline Wicro build requires its compiler to have been cached already. The image test uses synthetic GPIO inputs. The separate ALU replay runs the exact physical image with recorded operands; neither test programs the target.

## Runtime ABI

Little-endian word header at `0x20000100`: magic `0x43505254`, version `1`, slot count `4`, slot bytes `48`, capability bits indexed by opcode, and RCC reset flags. Each slot contains request sequence, opcode, three arguments, cancel sequence, completed sequence, status, start/end timestamps, and GPIOA/B IDR. Write arguments and buffers before publishing a new nonzero request; don't modify them again until completion. Cancellation writes the matching sequence. The queue is serviced in slot order and slots share the scratch area, so commands using the same scratch bytes must be serialized. Status values are success (1), invalid (2), cancelled (3), watchdog unavailable (4), or timeout/overrun (5). Timestamps are nominal 8 MHz SysTick ticks modulo $2^{24}$.

The reserved experiment region starts at `0x20000400`; the stimulus buffer occupies its first 2 KiB and results start at `0x20000c00`. Opcodes 1-5 cover snapshot, bounded drive, patterns, digital receive lock and sampling. Opcodes 6-15 cover EXTI, PWM, analog receive lock, ADC, DMA, serial receive lock, USART, SPI receive, timer-triggered ADC/DMA, and compiled ALU routines. No unchecked uploaded code execution is exposed by this mailbox.

On a drive command, SysTick enforces the local deadline and IWDG provides stall recovery with the debugger-freeze bit cleared. IWDG stays on after first use; the idle firmware services it. Reset only after confirming both sides are passive and the queue is idle. Reset is necessary before halting for a flash operation after using drive commands, and between incompatible GPIO lock configurations.