# MM32F0010A1T silicon comparison

Build Cortex-emu with `(cd tools/cortex-emu && bash wasm/build.sh)`.
Run `node host/cli/mm32-sweep.js` for offline regression with Arm GCC
and objcopy. Add the probe serial as the first argument for destructive
SRAM execution on the isolated 3.3 V fixture. The runner halts and resets
the target for each case, overwrites SRAM, then resets back to flash.
It checks CPUID and chip ID. The caller selects the fixture by serial.

The 2026-12-14 run compared eighteen programs on Cortex-M0 silicon and WASM.
Both used the same bytes at 0x20000100 with vectors below, a 128-byte
mailbox at 0x20000600 and initial stack pointer 0x20000800. Each row of
host/tests/mm32-silicon.json stores hexadecimal words with trailing
zeros omitted. Word 31 must contain 1234cafe. Seeded cases use xorshift32
with seed 0x02350a17. Checksums can hide collisions.

| Case | Silicon and replay agreement |
| --- | --- |
| CPU | Eight checkpoints across 100000 operand pairs and twelve operations |
| FLAGS | 65536 cases per instruction for ADC, SBC, ROR, ASR, LSL and LSR, including NZCV |
| IRQ and NEST | IRQ0 and IRQ1 in all 16 priority pairs, simultaneous and nested. Six nested pairs preempted |
| WAKE | WFI followed by one SysTick handler and return |
| SYSTICK | Twelve reloads from zero to 2047, COUNTFLAG after disable, VAL read and two CTRL reads |
| TIMER and EVENTS | TIM1, TIM3 and TIM14 wrap flags, all 256 low-byte event combinations per timer, trigger counter retention, TIM1 event bit 16 |
| GPIO | 4096 ODR, BSRR and BRR sequences per port plus all PB0/PB1 simultaneous set and clear combinations. CRC accumulated the same inputs |
| ADC | Eight single programmable slots, completion and channel tags. Conversion values excluded |
| BUS | Four reset reads each on UART1, UART2, SPI1 and I2C1. Writes at ADC offset 0x0c read zero and did not initiate a mask scan |
| RANGES | Every 16-bit PSC, ARR, CNT and CCR1 value on TIM1, TIM3 and TIM14, plus all 256 TIM1 DTG and repetition values |
| FILTERS | All 65536 CCMR1 and CCMR2 patterns per timer. TIM14 retained only the low byte of CCMR1 and returned zero for CCMR2 |
| MODES | TIM1 status after 2048 combinations of eight output compare modes, four alignments, direction, preload, polarity and eight CCR1 values from 0 to 42 at ARR 31 |
| ONESHOT | All 256 repetition counts in four TIM1 alignments at ARR 15. Checked stopped CEN, update flag and terminal count |
| DIVISORS | All 16-bit UART1/2 baud, SPI1 divider and I2C1 standard high and low counts. I2C minima were 6 and 8. Also checked cumulative masks for all 256 UART fraction writes |
| SEQ and SINGLE | All 512 ordered triples of channels 0 through 7 in each mode. Scan ended on the last tag and single conversion on the first |

Register readback does not establish effective baud rates, input glitch
rejection or waveform behavior. ONESHOT checks the final state within a
bounded polling loop. Exact pulse counts were not measured.

A separate halted-core SWD pin walk used one high then one low on each
line. RP2350 GPIO status matched all 512 settled bit observations. GP0
through GP15 connected through 470 ohms to PA11, PA12, PA3, PB0, PB1,
PA1, PA0, PA4, PA5, PA6, PA7, PA8, PA9, PA10, PA15 and PA2 respectively.
GP16 and GP17 carried SWDIO and SWCLK.

## Additional silicon cases

The serial-number run also checks reset flags after independent and
window watchdog expiration under reset vector catch. The observed flags
were 0x20000000 and 0x40000000 respectively in the watchdog field.
These are silicon-only checks. WFI wakeup does not establish sleep current
or deep sleep behavior.

Use `node host/cli/mm32-sweep.js SERIAL --isolated-lines` only with the
isolated wiring above. This selects the TSSOP20 map on the probe and leaves
that map selected. The target drives pins including push-pull PA0 and PA1
for an address-only exercise. Disconnect external devices first. The runner
checks for passive probe pins and zero output grants. The SRAM cases arm
the independent watchdog before mux changes, preserve PA13 and PA14,
and disable reset catch before starting. During capture the host releases
SWD and retries attachment for up to eight seconds after observation.
Recovery depends on the watchdog clock and working reset circuitry.

On 2026-12-14 each serial and TIM3 capture returned 4096 samples at 1 MHz. The sample
interval was 1 µs. A transition is bracketed by adjacent samples, so
interval quantization contributes up to one sample in either direction.
The probe clock lacks independent calibration. A timeout, overflow or
incomplete window fails the acquisition. The checks are functional smoke
tests. Treat absolute timing limits within that uncertainty as inconclusive.

| Path | Observed on the isolated fixture |
| --- | --- |
| UART1 PA12 and UART2 PA1 | Repeated 0x55 stimulus, alternating edges 50–51 µs apart |
| SPI1 PA5 and PA6 | Decoded 0x55 on eight rising clock edges |
| I2C1 PA0 and PA1 | Decoded 0xa2 and NACK with push-pull. Open-drain stalled without pull-ups |
| TIM3 PA8 | Period 200–201 µs and high time 50–51 µs |
| ADC | All eight channels read 0 low and 4079–4088 high on the final run using their GPIO drivers |

## Physical TIM1 and BLDC loop

The isolated run also sweeps all 256 dead-time codes on PA6 and PA7
at ARR 1600 and CCR1 800. Each 1600-sample window at 2 MHz contained
at least two transitions between complementary outputs. Mean sampled
both-low intervals at codes 31, 63, 127, 191, 223 and 255 were 4, 8,
16, 32, 63.17 and 126.33 µs. No simultaneous high was sampled.
Interval quantization is ±0.5 µs. Shorter overlaps can escape detection.

The MM32 runs a six-sector controller from SRAM. TIM1 drives three
complementary pairs on PA6/7, PA8/9 and PA10/15 at nominally 10 kHz
center aligned. The RP2350 samples 600 points at 2 MHz per step.
The host checks complementary duty and phase selection, integrates
the measured duty difference over ten 100 µs substeps and returns
Hall sector and rounded speed through the SWD mailbox.

The averaged two-phase model uses 12 V, 0.8 Ω, 1 mH, seven pole pairs,
0.04 N·m/A, 0.04 V·s/rad, inertia 0.00015 kg·m² and viscous friction
0.0002 N·m·s/rad. Load increases from 0.03 to 0.12 N·m at 60 ms.
All six sectors occurred. Simulated peak current reached 12.42 A and
speed fell from about 86 rad/s near the load change to 81.4 rad/s at
120 ms. These are model outputs. The host advances virtual time in
lockstep with discontinuous capture windows. Continuous real-time
feedback, switching transients and physical shaft response remain
untested. These captures are silicon-only.

## Other evidence and limits

A separate SRAM flash test checked that the final KiB was erased,
programmed 0x5aa5 at 0x08003ffc, verified 0xffff5aa5 after reset, and
issued page erase at that address. Both operations returned status 0x20.
The final full flash SHA-256 matched the pre-campaign value. This
one-off destructive test is excluded from normal replay.

Remaining limits include calibrated time and voltage, analog linearity,
serial reception, acknowledged open-drain transfers, flash endurance,
deep sleep and emulator parity for the physical-only cases.
