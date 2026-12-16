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

## Verification rerun

On 2026-12-15, the `module16` RP2350 build ran
`node host/cli/mm32-sweep.js SERIAL --isolated-lines` against Cortex-emu
`1ee8aa9`. All 18 live SRAM program signatures matched the archived
values and the emulator. Both watchdog reset-source checks passed. The
run also passed UART, SPI, push-pull I2C address, TIM3 PWM and ADC endpoint
checks, all 256 dead-time windows, and the 120-step, six-sector
host-lockstep workload. TIM3 measured 200–201 µs period and 50–51 µs
high time at 1 µs sample spacing. The GPIO-driven ADC endpoints were
0 and 4079–4088. The earlier standalone pin walk and flash experiment
were outside this rerun. No RP2350 signal pin retained ownership or
output enable afterward.

The Cortex-emu inventory credits scoped functional agreement for three
CPU entries and five peripheral entries. Its alternate-function counts
still require route-specific silicon and emulator agreement. Register
readback, physical-only captures and offline unit tests measure different
things.

## Expanded SRAM coverage

Use `--case=CRC32`, `--case=EXTIRQ`, `--case=CLOCKPWR` or `--case=IRQTHUMB`
for a focused run. Omit the selector to run the full program signature suite. The
clock prescaler case uses 10 kHz SWD because the core can slow below the
ordinary 250 kHz debug clock during the sweep.

| Case | Silicon and emulator agreement | Scope limit |
| --- | --- | --- |
| CRC32 | Reset state, all 256 independent data register byte values, and 16 word inputs tested with varied attempted seed values at offset 0x10. Reset reloads a fixed all-ones seed. | Word writes only |
| EXTIRQ | Software triggers on lines 0–15 with interrupts masked and enabled at EXTI, write-one-to-clear, NVIC group pending, and two EXTICR patterns per register | Pending flags and mux readback. External edges and ISR timing remain open |
| CLOCKPWR | 16 AHB/APB prescaler combinations, PWR reset reads, and low control field values 0–3 | Register readback only. No absolute clock measurement or deep-sleep test |
| IRQTHUMB | IRQ0 with an even handler address escalates to HardFault, and the intended IRQ handler never runs | A valid HardFault vector was installed. The separate IRQLOCKUP case covers double-fault lockup. |

A preliminary PWR reset-bit experiment retained the control bits on
silicon and cleared them in the model. A subsequent run that read the
reset register while asserted lost SWD access during the case at 250 kHz.
The final slower case excludes reset assertion. The isolated reset probe below resolves the control retention discrepancy without changing the clock prescalers.

## Timer and UART route matrix

The complete hardware batch matched 24 SRAM signatures and both timer
and UART route archives, passed both watchdog reset-source checks, and
repeated the 256 dead-time windows and six-sector HIL exercise. The
matrix now records 22 matched AF entries among 26 listed routes. The
previous 13-entry inventory contained timer candidates that this sweep
did not reproduce. The remaining four listed entries are unverified
UART receive or I2C routes.

Run the full isolated campaign to include both route matrices. For a
focused hardware run use `--isolated-lines --case=TIMERROUTES` or
`--isolated-lines --case=UARTROUTES` with the probe serial. Omitting the
serial replays the selected SRAM program in Cortex-emu against the
archived silicon signature.

| Batch | Design points | Observed and replayed |
| --- | ---: | --- |
| Timer PWM routing | 3 timers × 16 AF selectors × 16 bonded signals = 768 | 20 active TIM1 and TIM3 routes. Distinct 10%, 20%, 30% and 40% duties identify main channels. Inverted duties identify complementary outputs. |
| UART TX routing | 2 UARTs × 16 AF selectors × 16 bonded signals = 512 | UART1 PA12 AF1 and UART2 PA1 AF2 reproduced repeated 0x55 transitions. |
| TIMERIRQ | 3 timers × 8 software event selectors = 24 | Event status and NVIC pending with each source isolated. Includes TIM14 update, compare 1, commutation and break pending. |
| TIMERBREAK | 4 TIM1 lock levels | BDTR, CCMR and CCER writes after configuration, software-break flag, and MOE behavior with break input disabled. |

The probe observes pins without drive grants. The archived [timer
signatures](../host/tests/mm32-timer-routes.json) and [UART
signatures](../host/tests/mm32-uart-routes.json) use probe GPIO numbers
from the fixture map above. The replay runs the same SRAM program and
extracts those signatures from emulator pin output state. The matrix
contains the observed TX and PWM routes. The tested waveform, fixture
and AF configurations bound negative results. No TIM14 PWM route was
observed at the selected stimulus, and RX and I2C routes remain open.

Captures use nominal 2 MHz sampling, 2048 points for timer PWM and 4096
for UART. The timer classifier checks complete periods within 1.5% of
200 µs and compares integer percent duty. The UART classifier requires
eight successive alternating intervals within 4% of 50 µs. Measurements
have 0.5 µs sample spacing and no independent clock calibration. Neither
classifier qualifies edge-to-edge jitter, output drive strength or
absolute frequency accuracy. TIMERIRQ checks pending state, and
TIMERBREAK does not exercise a physical break input.

## Input and scratch-flash milestone

Run `node host/cli/mm32-input-sweep.js SERIAL` on the isolated fixture or
substitute `--replay` to validate the [archived observations](../host/tests/mm32-input-silicon.json).
The runner uses temporary GPIO input locks, a receiver policy and a
cooperative stimulus lease. It releases the lease, clears routing grants
and resets the target. The target runs from SRAM during the driven tests.

| Experiment | Result | Boundary |
| --- | --- | --- |
| Timer inputs | 768 mux points, seven direct capture routes | Six TIM1 routes and PA2 AF4 TIM3 CH2. These share existing alternate functions with PWM and are counted once in the inventory. Filters and encoder behavior remain open. |
| TIM1 external break | PA4 AF2 low pulse set BIF and cleared MOE. 16 points started with MOE set and 240 did not. | Points starting with MOE clear are inconclusive. The campaign checks register state, with no loaded bridge attached. |
| EXTI | All 16 bonded inputs, two polarities and two interrupt mask states matched | Pending register and NVIC group bits. The stimulus includes both edges and selects one polarity per case. ISR latency was outside scope. |
| TIM1 input intervals | 16 measured intervals matched within one counter tick | PA8 AF1 with paired rising/falling capture and four prescalers. The stimulus uses the probe clock without independent frequency calibration. |
| UART receive | 512 stimulus frames across the pin and function matrix did not establish a working receive path | Inconclusive. No UART RX coverage credit. |
| PWR reset | Control bits read 3 before and after the RCC APB bit 28 reset pulse | Control retention only. Deep sleep and wake remain open. |
| IRQLOCKUP | Invalid IRQ and HardFault vectors produced hardware debug lockup and the same emulator state | The runner observes DHCSR S_LOCKUP directly and resets the device from SWD. |
| FLASHHALF | Eight halfword programs and one 1 KiB page erase agreed with the emulator | Only run on an erased final page. The runner checks all 16 KiB against pre-test readback after cleanup. No option bytes, erase timing or endurance claims. |

The full isolated SRAM command skips physical scratch-flash writes.
Select them explicitly with `--case=FLASHHALF`. The silicon and emulator
lockup observations are normalized to a boolean in the signature format.
FLASHHALF verifies functional completion. The expanded program and erase
timing cases are below.

## Flash read, program, erase and timing

Use `--case=FLASHCAL8`, `--case=FLASHCAL24` or `--case=FLASHCAL48` with
the probe serial for the destructive scratch test. Each run requires the
last 1 KiB to be erased, programs every one of its 512 halfwords, checks
byte, halfword and word reads and the low-address alias, then erases the
page. It compares all 16 KiB against the pre-test readback after reset.
The normal isolated run skips the destructive cases. `--case=FLASHKEY`
tests access control without writing the flash array.

| Nominal HCLK | Program, cycles per halfword | Erase, cycles | 32 word loads SRAM / flash | Sequential routine SRAM / flash | Backward-branch loop SRAM / flash |
| --- | ---: | ---: | ---: | ---: | ---: |
| 8 MHz | 484 | 73,193 | 68 / 98 | 40 / 41 | 135 / 229 |
| 24 MHz | 1,243–1,245 | 219,401 | 68 / 131 | 40 / 43 | 135 / 324 |
| 48 MHz | 2,438–2,443 | 438,793 | 68 / 131 | 40 / 43 | 135 / 324 |

These are silicon SysTick counts from the archived calibration vectors.
Program and erase counts include surrounding SRAM instructions and status
polling. The probe did not measure HCLK against an independent clock.
The 24 MHz point used the 48 MHz source with AHB divided by two. The 8 MHz
case used latency zero and the other cases used latency one.

The CPU store stalls through halfword programming. Erase exposes a busy
interval to polling code and sets EOP when complete. Reprogramming a
non-erased halfword with a different value or zero left it unchanged and
set the program-error flag. The flag survived the tested status writes,
while writing EOP cleared EOP. A wrong second unlock key raised HardFault
and left the controller locked.

Replay checks data and status exactly. It allows six cycles for program,
four for the load and fetch routines, and 0.1% plus 32 cycles for erase.
The model is calibrated for the measured clock configurations and code
patterns. Option bytes, write protection, mass erase, interrupted
operations, endurance, and absolute timing over voltage and temperature
remain outside this campaign.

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
