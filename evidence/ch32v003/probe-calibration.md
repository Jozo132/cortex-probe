# CH32V003 probe qualification and cortex-emu timing

2026-12-20, RP2350A Blackpill serial `22FAAD0DBB8CB83E`, installed
`blackpill-connected` build `runtime-gpio18`. The persisted fixture selected
WCH Master and Ardulink, GP16/PD1 through 470 Ω, GP0–GP15 mapped for passive
capture, and no probe output grants. The RP2350 was not reflashed.
The target reported 16 KiB flash and `0x00310500` through both the memory-mapped
signature and the debug part register. The signature matches the F4U6 model.
The fixture description names F4P6. Package markings were not inspected.
Both 20-pin emulator variants gave the same mailbox values except CHIPID.
[CH32V003 package signatures](https://riscv-mcu.defert.com/CH32V003/info.html#code-dexemple)

## Flash and WCH serial debug

- The standard host programmer wrote, read back and verified both test
  payloads at `0x08000000`. The main image was 1,784 bytes
  (SHA-256 `d933feab8fb168d79a588c6003ee69b42e55dc8ed23dc1b40d727ca7ad52ab86`).
  The 1,788-byte explicit ADC-trigger variant remains installed
  (SHA-256 `7d88b1aa685acc09c8976d0985673d396ac43855a5fb1ffffc6aff4b3d64154c`).
  The client reported minichlink revision `45ebf8e615a665619160bc798b3a51094c6f38e5`.
- Native Master completed 40 attach/release cycles with four CPBR reads
  apiece. CPBR was `0x00010403`, CFGR `0x5aa50401` and HARTINFO
  `0x002120f4`. DMSTATUS was `0x004f0382` halted and `0x004f0c82`
  resumed. Abstract reads returned MISA `0x40800014`, SP `0x200007f0`,
  valid DPC and MHARTID zero, with ABSTRACTCS `0x08000002`.
- With the hart halted and ABSTRACTAUTO cleared, all 4,096 DATA0
  write/read pairs matched. The test used repeated boundary patterns and
  xorshift32 from seed `0x92e5a041` with shifts 13, 17, 5. USB host round
  trips had median/p95 of 0.254/0.309 ms for reads and 0.246/0.302 ms for
  writes. One earlier transition from minichlink left
  `ABSTRACTAUTO=1` and `ABSTRACTCS=0x08000302`. The raw test explicitly
  cleared both before using DATA0 as scratch.
- Ardulink GDB read PC, SP and the SRAM mailbox and stepped a compressed
  NOP from `0x6dc` to `0x6de`. The post-detach capture showed live
  PWM and no software GPIO, UART or SPI activity. A target reboot
  restored all four. This run establishes attach, read and step.
  The [GDB detach follow-up](gdb-detach.md) reproduced the failure and
  verified that the patched host debugger releases the running target
  without a reset.
- GP16 returned to passive input with no owner or observers after
  release, 250 ms watchdog expiry, STOP and Master disconnect. STOP
  deliberately lit GP25. RECOVER cleared it. The final state was
  DMSTATUS `0x004f0c82`, 60 software-GPIO edges in a 500 µs window,
  passive probe fixture pins, and GP24/GP25 low.
- The SWIO PIO clock is nominally 10 MHz. Host round trips include USB
  and scheduling. SWIO pulse width, turnaround margin and analog edge
  quality need an independent observation path. The probe self-test
  passed its connected-fixture GPIO check and fenced 68 other tests.

## Same-image replay

cortex-emu revision `cf89b4a15e46923c52ad911a7c5f99fc61788f3c`, rebuilt
with LLVM 21.1.8. The target image used `rv32ec_xwchc`, `ilp32e`, and the
address-zero flash boot alias on both machines. The main silicon mailbox
was identical across three boot/read cycles. Both reached the completion
signature with no recorded trap.

| Check | Silicon | cortex-emu |
| --- | --- | --- |
| MISA, flash capacity | `0x40800014`, 16 KiB | Same |
| Reset RCC_CFGR0 | `0x00000020`, HSI ÷3 | `0x00000050`, modeled HSI ÷6 |
| GPIO push-pull and input readback | High masks PA `0x06`, PC `0xff`, PD `0x7d`, then zero | Same |
| EXTI0 software trigger through PFIC | Pending set, vector entered, pending cleared | Same |
| DMA1 SRAM-to-SRAM, 32-bit increment on both sides | Transfer complete, 8/8 words equal, count zero | Same |
| I²C1 register programming | CTLR2 `24`, CKCFGR `120`, RTR `25` | Same |
| ADC1 internal reference, initial calibration/start sequence | Calibration cleared, EOC set, code 373, EOC cleared on read | Calibration cleared, observed EOC, read zero, EOC still set after read |
| ADC1 internal reference, EXTTRIG enabled before calibration and explicit regular SWSTART | Code 374, EOC cleared on read | Code 372, EOC cleared on read |
| TIM1/TIM2 PWM configuration | 1,920 / 2,400 HCLK cycles per period from configuration | Counter wraps near 1,920 / 2,400 simulated HCLK cycles |
| USART1 and SPI1 transmit | UART bit pattern consistent with repeated `0x55`. 664 complete SPI frames decoded as `0xa5`, zero mismatches | Transmit FIFOs delivered `0x55` and `0xa5`. GPIO API did not expose corresponding alternate-function waveforms |

The RCC reset value on silicon agrees with the current reference manual.
The ADC follow-up bounds the initial discrepancy to how the conversion
sequence is started. The model accepts a second ADON write as a start
when EXTTRIG is clear, so polling after the later SWSTART can observe an
earlier EOC in that sequence. The two-code explicit-trigger difference
is a single internal reference measurement with unmetered VDD.
[WCH CH32V003 reference manual](https://ch32-riscv-ug.github.io/CH32V003/datasheet_en/CH32V003RM.PDF#page=17)

### Core timing

The firmware explicitly selected HSI without AHB division and configured
SysTick to count HCLK. Flash ACTLR read zero. Each kernel was bounded by
two SysTick reads and ran from flash with 32-bit instructions. Numbers
include the counter-read interval, and describe this compiler image and
configuration. The observed cycle deltas were identical after three boots.

| Kernel | Silicon HCLK ticks | Simulated ticks | Emulator minus silicon |
| --- | ---: | ---: | ---: |
| 128 unrolled dependent ADDI instructions | 130 | 129 | −1 (−0.8%) |
| 128 iterations of ADDI and BNEZ | 512 | 384 | −128 (−25.0%) |
| 128 iterations of SRAM LW, ADDI and BNEZ | 768 | 512 | −256 (−33.3%) |

The last two kernels show a loop timing deficit of roughly one tick per
iteration and one additional tick per SRAM load in this layout. A
taken-branch alignment sweep and flash wait-state sweep are needed before
assigning instruction-wide corrections.

### Passive timing capture

Six 8,000-sample windows at 20 MHz and four at 10 MHz, triggered by a
rising TIM2 edge. The table uses 20 MHz data. The 10 MHz captures agreed
within their sample quantization. Sample spacing was 50 ns and 100 ns
respectively. The width or period quantization bound is one sample,
plus unmeasured reference-clock and pad/synchronizer effects. Period
min/max are observed spreads. No overflow occurred. A separate static
GP8 rising-edge capture reached the timeout and canceled to idle.

| Signal | Intervals at 20 MHz | Mean | Observed min–max |
| --- | ---: | ---: | ---: |
| TIM1 CH1, PD2 / GP10 | 24 | 80.583 µs | 80.55–80.60 µs |
| TIM2 CH1, PD4 / GP2 | 12 | 100.733 µs | 100.70–100.75 µs |
| Software GPIO, PC3 / GP12 | 138 | 16.536 µs | 16.50–16.55 µs |
| USART1 TX, PD5 / GP1, two bit times | 130 | 17.459 µs | 17.45–17.50 µs |
| SPI1 SCK, PC5 / GP6, within a frame | 2,033 | 0.671 µs | 0.65–0.70 µs |

The PWM high times averaged 20.150 µs for TIM1 and 25.194 µs for TIM2,
close to the configured 25% duty. The two timer periods imply an HCLK of
about 23.83 MHz relative to the probe clock. The software GPIO period is
about 394 silicon HCLK ticks versus 326 simulated ticks. Twelve probe
data pins showed transitions during the steady test (`0xfcee`). The
GPIO register test exercised all sixteen target pads. The four remaining
physical data paths did not have independently verified transitions.
UART capture measured bit time from an alternating pattern. It did not
establish frame alignment or RX behavior.

No external source or peer was used for ADC/OPA, I²C bus transfers,
UART/SPI RX, or external timer/EXTI stimulus. Boot ROM, option bytes,
physical NRST and SWIO electrical timing were outside this run.

## Verification

`ctest --test-dir build-tests --output-on-failure` passed 33 tests,
`npm --prefix host test` passed 210, and
`node --test tools/cortex-emu/tests/ch32v003.test.cjs` passed all six
with LLVM 21 on PATH. The bench programs, capture runner and raw results
are local under `build/ch32-qualification/`. The target programming,
debug and SRAM read entry points were:

```sh
node host/cli/cortex-probe.js --serial 22FAAD0DBB8CB83E program build/ch32-qualification/adc-check.bin
node host/cli/cortex-probe.js --serial 22FAAD0DBB8CB83E debug
build-deps/minichlink/minichlink -C ardulink -c /dev/ttyACM1 -r build/ch32-qualification/adc-silicon.bin 0x20000000 128 -b
node build/ch32-qualification/live.mjs
node build/ch32-qualification/replay.mjs ./adc-check.bin
```
