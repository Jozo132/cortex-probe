# WinnerMicro W600 (W600-PICO) silicon qualification and WCET/RTA timing record

2026-12-26, RP2350A Blackpill serial `CF6088FCDF03D1A3`, profile
`blackpill-connected`, saved policy [w600-pico.json](../../host/targets/w600-pico.json)
(`outputs: 0` passive baseline, Arm SWD on `GP8` = PB6/SWDIO and `GP7` = PB7/SWCLK).
Machine-readable archive: [silicon-qualification.json](silicon-qualification.json).

## Target identity and wiring

- **SWD**: `CPUID = 0x412fc231` (Arm Cortex-M3 r2p1), `FP_CTRL = 0x00000260` (6 code breakpoints, 2 literal comparators), `DWT_CTRL = 0x4f000000` (`NOCYCCNT = 1`), `ICTR = 0x00000001` (42 external IRQs).
- **Memory**: 256 KiB Boot ROM (`0x00000000..0x0003FFFF`), 1 MiB internal Puya `P25Q80H` QSPI Flash (`0x08000000..0x080FFFFF`, JEDEC `0x146085`), 288 KiB SRAM (`0x20000000..0x20047FFF`).
- **Native debugger & QSPI flasher**: Attach, halt, register R/W, full 288 KiB SRAM R/W, single-step, 4 KiB QSPI sector erase + 256 B page program + readback verify at `0x080ff000` (`757 ms`), FPB hardware breakpoint hit at `0x080ff002`, and clean session release all verified on live silicon.
- **Fixture map**: `GP0 = RESET`, `GP1 = WAKEUP`, `GP2 = PB12`, `GP3 = PB11`, `GP4 = PB10`, `GP5 = PB9`, `GP6 = PB8`, `GP7 = PB7 (SWCLK)`, `GP8 = PB6 (SWDIO)`, `GP9 = PB18`, `GP10 = PB13`, `GP11 = PB14`, `GP12 = PB15`, `GP13 = PB16`, `GP14 = PB17`, `GP16 = PA1`, `GP17 = PA0`.

## Calibrated WCET/RTA timing benchmarks (`SysTick->VAL` @ 40 MHz & 80 MHz)

Because W600's Cortex-M3 r2p1 omits `DWT->CYCCNT` (`NOCYCCNT = 1`), all
cycle-accurate WCET/RTA measurements use the 24-bit CPU-clock `SysTick->VAL`
(`CLKSOURCE = 1`) down-counter.

| Kernel | Clock | Live W600 silicon (cyc) | `cortex-emu` (`CORTEX_EMU_DEVICE_W600`) | Error |
| --- | ---: | ---: | ---: | ---: |
| Empty `SysTick->VAL` read | 40 / 80 MHz | 1 | 1 | 0.00% |
| `ADDS` (16-bit Thumb) ×128 | 40 / 80 MHz | 195 | 195 | 0.00% |
| `ADD.W` (32-bit Thumb-2) ×128 | 40 / 80 MHz | 387 | 387 | 0.00% |
| `MUL.W` ×128 | 40 / 80 MHz | 390 | 388 | -0.51% |
| `SDIV` ×16 (`0 / 7`) | 40 / 80 MHz | 51 | 50 | -1.96% |
| `SDIV` ×16 (`7 / 7`) | 40 / 80 MHz | 83 | 82 | -1.20% |
| `SDIV` ×16 (`123456789 / 7` iter) | 40 / 80 MHz | 92 | 98 | +6.52% |
| `SDIV` ×16 (`0x7fffffff / 3` iter) | 40 / 80 MHz | 150 | 149 | -0.67% |
| `UDIV` ×16 (`0x80000001 / 3` iter) | 40 / 80 MHz | 147 | 150 | +2.04% |
| `SMULL` ×64 | 40 / 80 MHz | 198 | 196 | -1.01% |
| Branch loop (`SUBS; BNE`) ×128 | 40 / 80 MHz | 1,147 | 1,147 | 0.00% |
| `LDR` SRAM ×128 | 40 / 80 MHz | 197 | 194 | -1.52% |
| `STR` SRAM ×128 | 40 / 80 MHz | 307 | 324 | +5.54% |
| `LDR` Boot ROM (`0x00000000`) ×128 | 40 / 80 MHz | 195 | 193 | -1.03% |
| `LDR` QSPI Flash (`0x080ff000`) ×128 | 40 / 80 MHz | 9,863 | 9,857 | -0.06% |
| `LDR` APB (`GPIOA_DATA`) ×64 | 40 MHz | 452 | 449 | -0.66% |
| `LDR` APB (`GPIOA_DATA`) ×64 | 80 MHz | 646 | 641 | -0.77% |
| `LDMIA` 4-reg burst ×64 | 40 / 80 MHz | 452 | 452 | 0.00% |
| `NVIC_STIR` ISR entry latency | 40 / 80 MHz | 28 | 28 | 0.00% |
| `NVIC_STIR` ISR round-trip | 40 / 80 MHz | 50 | 50 | 0.00% |
| `TIMER0` 100 µs (40 MHz CPU) | 40 MHz | 4,029 | 4,019 | -0.25% |
| `TIMER0` 100 µs (80 MHz CPU) | 80 MHz | 8,051 | 8,029 | -0.27% |

## 2.4 GHz 802.11 b/g/n Wi-Fi MAC / BBP / RF Radio (8/8 PASS)

The same `suite_wifi_radio.bin` image passed 8/8 suites on both live W600-PICO
silicon and `cortex-emu` (`CORTEX_EMU_DEVICE_W600`):

- **2.4 GHz RF Transceiver SPI (`0x40011400`)**: `RF[0] = 0x0502`, 22 hardware RF registers (`RF[0..21]`) read back; live PLL synthesizer tuning verified on **Ch 1** (2412 MHz, `0xa203/0x3333`), **Ch 6** (2437 MHz, `0xa209/0xdddd`), **Ch 11** (2462 MHz, `0xa600/0x8888`), and **Ch 14** (2484 MHz, `0xa606/0x6666`).
- **BBP & Wi-Fi Memory Manager**: `0x40000A00 = 0x58505000`, `0x40000B00 = 0x00040200`, `0x40000800..0x40000814` TX/RX buffer base & counts.
- **802.11 MAC & Security Engine (`0x40001400..0x40001EF0`)**: MAC address (`0x40001414/18`), Security Key RAM (`0x40001800`), MAC INT mask (`0x40001494`), RX control (`0x40001468`/`0x40001EC8`/`0x40001EF0`), 802.11 TX DMA descriptor completion (`0x80000000` -> `0x0000f000`), RX descriptor ring, virtual-air RX injection (`SEC_RX_IRQn` #6), and `PMU_WLAN_STTS = 0x000003e4`.

| Wi-Fi Radio operation | Live silicon (cyc @ 40 MHz) | `cortex-emu` (cyc) | Error |
| --- | ---: | ---: | ---: |
| 2.4 GHz RF SPI write (`0x40011400`) | 523 | 533 | +1.91% |
| 2.4 GHz RF SPI read (`0x40011400`) | 519 | 540 | +4.05% |
| 802.11 MAC 64-bit TSF 100 µs (`0x40001498`) | 3,986 | 3,990 | +0.10% |
| 802.11 TX DMA completion (1 Mbps / 54 Mbps) | 51 / 30 | 25 / 24 | status `0x0000f000` exact |

## Peripheral, crypto, and physical PIO capture results

- **Same-image differential replay (16/16 PASS)**: Core ARMv7-M (`CPUID`, `SDIV`/`UDIV`/`SMULL`/`RBIT`/`CLZ`/`REV`, `LDREX`/`STREX`, SRAM bit-banding `0x22000000`, `SVC`/`SysTick`/`NVIC_STIR`), `CLK_RST` 40 MHz -> 80 MHz switch, `GPIOA`/`GPIOB` + peripheral bit-banding `0x42000000`, `TIMER0` periodic NVIC IRQ #26, `WDG` countdown + IRQ #32, `PMU`/`RTC` calendar readback, `DMA` Ch0 256 B mem-to-mem + IRQ #13 (`840` cyc), `CRYPTO` CRC-32 IEEE (`0xcbf43926`, `102` cyc), `CRYPTO` SHA-1 (`a9993e36 4706816a ba3e2571 7850c26c 9cd0d89d`, `302` cyc) + MD5 (`98500190 b04fd23c 7d3f96d6 727fe128`), `CRYPTO` NIST FIPS-197 AES-128 ECB encrypt + decrypt (`3925841d 02dc09fb dc118597 196a0b32`, `117` cyc), `CRYPTO` 32-bit RNG, `UART0/1/2`, `LSPI` master (`TRANSFER_DONE`), `I2C`, `PWM`, `SD_ADC` (`8192`), and `QSPI_FLASH` JEDEC `0x146085` + XIP readback `0x57363030`.
- **Physical 0.5–2 MHz PIO captures (4/4 PASS)**:
  - **13-pin GPIO Walk-1** (500 kHz, 2048 × 32-bit wideGpio samples = 4.096 ms): all 13 wired GPIOs (`PB12/GP2`, `PB11/GP3`, `PB10/GP4`, `PB9/GP5`, `PB8/GP6`, `PB18/GP9`, `PB13/GP10`, `PB14/GP11`, `PB15/GP12`, `PB16/GP13`, `PB17/GP14`, `PA1/GP16`, `PA0/GP17`) verified with 200 µs high pulses.
  - **4-channel Hardware PWM @ 1 kHz** (1 MHz, 4096 samples): `CH0 (PB18/GP9)` `997.67 µs` / `24.37%`, `CH1 (PB17/GP14)` `997.33 µs` / `48.74%`, `CH2 (PB16/GP13)` `997.67 µs` / `75.63%`, `CH3 (PB15/GP12)` `997.67 µs` / `9.72%`.
  - **UART1 TX @ 115200 8N1** on `PB12/GP2` (1 MHz, 4096 samples): 43 bytes decoded (`"W600PICO\n"` repeated).
  - **LSPI Master TX @ 250 kHz** on `PB16/GP13 (CK)`, `PB15/GP12 (CS)`, `PB18/GP9 (MOSI)` (2 MHz, 4096 samples): 192 clock rises, `0x34125aa5` exact byte order of `0xA55A1234`.

## RSA accelerator follow-up

With the same fixture and halted W600, the host issued aligned SWD
transactions directly to the shared QSPI/A window at `0x40002200` and
the B, M, D and control windows at successive 256-byte offsets. No target
image or flash writes were needed. The command sequence follows the
[W60x driver](https://github.com/w600/sdk/blob/master/platform/common/crypto/wm_crypto_hard.c).

For each of 4, 8, 16, 32 and 64 words, let R be 2 raised to the operand
width in bits. With M = R − 1, MC = 1, A = 3 and B = 5, commands
24, 20, 2c and 28 (hex) produced D = 15, A = 225, D = 50625 and
A = 253125. With M = R − 59, MC = 2693454067 and B = 59, command
24 preserved A = R − 62 in D. Squaring A = R − 118 with command 2c
returned D = 59. All 30 full results, control readbacks and IRQ 38
pending bits matched the emulator regression in `tests/w600.test.cjs`.
The host acknowledged each command with zero and cleared the pending bit.
Saved buffer and configuration words read back correctly after restoration.
The core remained halted and the fixture output mask remained zero.

Exploratory two-word products varied across runs and a three-word identity
product disagreed. These widths remain unsupported. Other widths, interrupt
delivery to a running handler, complete RSA signatures and cycle timing
remain unqualified.

## Factory receive ADC exploration

The RP2350 fixture above (0.1.0 local, Node 22.22.3) attached over SWD
to the halted W600, JEDEC `0x146085`. No application image, flash write,
packet TX, tone generator or factory calibration procedure was used.
This is a silicon observation only. The emulator's packet injection
does not exercise the ADC.

The [W60x SDK WLAN archive](https://github.com/w600/sdk/blob/a3aa672e8fb87c1cda7420ab59e7cdf1b8271c3e/lib/libwlan.a)
contains `tls_rx_data_from_adc` in `tls_wl_rf.o` and `data_acquire_once`
and `read_IQ_data` in `tx_lo_cal.o`. The RX routine extracts two ten-bit
fields per word and caps its print loop at 1024 words. The calibration
routine's signed conversion does not establish the RX encoding.

| Address | Observation in this fixture |
| --- | --- |
| 0x40000A1C | RX routine clears bits 28 and 27 |
| 0x400014CC | RF idle setup 0x190, receive selection 0x19C |
| 0x40000B00 | Set bit 22 relative to baseline 0x40200 |
| 0x40000B08 | Baseline 0x05FFE000. Sweep used 0x21FFE000, 0x31FFE000, then 0x35FFE000 for arm, acquire and stop |
| 0x4001C000 | 1024 readable packed words after acquisition. Maximum depth unknown |
| 0x20008000 | SDK alternative address. No observed update in first 4 KiB. Do not assume this SRAM is free |

With RF setup omitted, three initial SRAM reads matched preexisting data.
The peripheral window gave constant pairs (0,0), then (115,115) with
0x19C selected. With the SDK 20 MHz RF table applied over RF SPI
(registers 3–21 except 13, register 6 toggle and table entries 22–29),
three acquisitions gave 999, 993 and 1004 distinct pairs. A separate
6/1/11/6 pass yielded 24/24 stable full-window rereads. In four checks
the first 64 words were already stable during acquisition. This does
not demonstrate live streaming or determine the trigger edge.

### Receive tuning sweep

Tune RF registers 1 and 2 per SDK `rf_chan24g_20m`, verify readback,
then select RX and allow 5 ms settling. Channels 1 through 11 followed
by 6 again, four bursts each with requested host waits of 1, 2, 5 and
20 ms before stop. SWD adds latency. All 48 bursts were distinct,
48/48 first-64-byte rereads matched, no timeout occurred and all 49152
words had bits 31–20 clear. Raw sweep SHA-256
`3ee1f6ba0de62438fad7bd45fa522114117f94716b20a53885a60f9df8739611`.

Use bits 9–0 plus j times bits 19–10 as unsigned codes, subtract each
burst mean, apply a Hann window and compute a 1024-point complex FFT.
Normalize power by each burst's total and take the per-bin median over
four bursts. All bursts included, including a clipped channel 6 burst
with 89.6% of pairs at a rail on at least one component.

| Channel | Nominal center (MHz) | Median peak bin | Individual peaks matching |
| --- | ---: | ---: | ---: |
| 5 | 2432 | +205 | 4/4 |
| 6 | 2437 | +77 | 2/4 |
| 7 | 2442 | −51 | 4/4 |
| 8 | 2447 | −179 | 4/4 |
| 6 repeat | 2437 | +77 | 4/4 |

The slope implies 5 MHz × 1024 / 128 ≈ 40 MS/s complex, or 25.6 µs
per burst. Bin spacing would be 39.06 kHz. This is an inference from
nominal tuning, without an independent timebase or uncertainty bound.
The line near 2440 MHz could be a clock harmonic. No calibrated external
source established antenna sensitivity, bandwidth, absolute polarity,
image rejection, continuous operation or overflow behavior.

Cleanup verified channel 6, the four control baselines, checked SRAM,
halted core and fixture outputs zero after session release. Exact RF
restoration is inconclusive. RF[7] read 0x8962 after writing its original
0x0162. RF[9,11,15,16] varied across reads. Reinitialize the radio before
using this fixture for further calibrated measurements.

## DMA and USB serial burst receiver

The same probe and fixture were used with a second USB connection
(CH340, 1a86:7523, UART0). Opening the serial port can reset the running
application. Halted via SWD and reinitialized the volatile receive path
with the SDK RF table and WLAN clocks enabled. Used SRAM
`0x20040000..0x200421FF`, including a temporary capture program at
`0x20042000`. No flash programming. SHA-256 of the receiver image
`7e83997fc8102cd4a72bbdf8f4c349a398f5409dca21a7d7e7dd8f0233f3fd51`.

### Capture depth and DMA0

- The largest verified contiguous window was 1024 complex samples
  (4096 bytes). The next 4096 bytes in an 8192-byte DMA copy contained
  one repeated value. Spot checks through offset 0x3C00 also read constant
  blocks. Varying the field at bit 13 of 0x40000B08 from 255 through
  4095 did not shorten the changing region. Other modes remain untested.
- DMA0 with incrementing word addresses from 0x4001C000 to 0x20040000
  matched direct SWD reads for 1024, 2048 and 4096 bytes. Three more
  copies without rearming were identical. Rearming changed the result.
- With capture stopped, the first 16 RAM-driven copies of one burst had
  identical word sums. The next 16 individually rearmed and stopped
  bursts had distinct sums. With stop omitted, all 32 sums were identical,
  including the 16 rearmed cases. No continuous I/Q source was demonstrated.
- SysTick VAL reads around DMA start through completion polling gave
  26698 ticks for control 0x10004A and 12874 for 0x1000CA, each 16/16
  after stop. LOAD 159999, modulo 160000, nominal CPU 80 MHz
  (CLK_DIV_CTL 0x20212). Assuming CPU clock and no missed wrap these
  are 333.7 and 160.9 µs including overhead, versus ~25.6 µs per burst.
  Resolution one tick. MAC TSF did not advance here. No independent
  timebase, calibrated uncertainty or overflow detection. These are
  observations, not timing bounds. Stopped-copy timing image SHA-256
  `0eef64f489677fee04ba2be2b39e5918e74c889fea67b329f3032d9037073c9c`.

### Transfer and response

UART0 at 2 Mbaud passed 3/8 initial frame checks. At 1 Mbaud the
20-frame smoke test and 204/204 coarse and 336/336 fine sweep frames
passed length, sequence and additive checksum checks. Frames have 1024
little-endian packed words, word sum, zero-based sequence and WIQ6 footer.
Browser sessions used 12-frame batches with host gaps. On channel 6 at
standard gain and channel 7 at reduced gain, the dashboard showed 22.0
and 21.9 bursts/s respectively with no observed modulo-12 gaps. Both
exports were 8192 bytes of mean-removed complex float32. Entire missing
batches would be invisible to this counter. The capture duty factor is
approximately 0.056% at 22 bursts/s.

RF[11] codes 0x6600 and 0x7E00 alternated four times at channel 6.
The latter reduced the observed 2440 MHz line by 3.3, 2.3, 4.3 and
3.4 dB (rounded group levels). No absolute gain or AGC law established.
For each setting, take the median Hann spectrum over 12 bursts, then sum
five power bins around the expected peak. With 0x6600 and nominal
fractional tuning, measured levels relative to the +6 MHz group were:

| Absolute offset (MHz) | Positive side (dB) | Negative side (dB) |
| ---: | ---: | ---: |
| 6 | 0.0 | −0.4 |
| 7 | −1.4 | −0.6 |
| 8 | −1.3 | −1.2 |
| 9 | −2.4 | −1.9 |
| 10 | −6.3 | −5.8 |
| 11 | −11.5 | −12.1 |
| 12 | −17.0 | −17.7 |
| 13 | −22.4 | −22.4 |
| 14 | −25.5 | −25.4 |

This suggests roughly 18–20 MHz between the −3 dB crossings. The line
could be internal, its stability is unknown, and mean removal suppresses
DC. External calibrated bandwidth and sensitivity remain unqualified.
Stop restored checked scratch, CPU registers and UART baud and left the
target halted with fixture outputs zero. Exact analog state remains
unverified. Reset before returning the board to application use.
