# Profile A virtual CNC

The dedicated encoder runner passed static authorization and release checks on
the bench. The first nominal X motion run is not qualified: the GPIO IRQ
capture mismeasured DIR setup relative to an independent PIO witness. No
disturbed, concurrent-axis, or live USART2 stress measurements are qualified.

## Routing and controller

The routes agree with [the Profile A descriptor](../host/targets/blue-pill-rp2350a.json)
and the default mappings in [ST RM0008 Rev 21](https://www.st.com/resource/en/reference_manual/cd00171190.pdf),
sections 9.3/9.4 and TIM2–TIM5 encoder-interface mode (Table 85).

| Axis | STEP on TIM1 | DIR | Encoder CH1/CH2 |
| --- | --- | --- | --- |
| X | PA8 CH1 / GP8 | PB0 / GP15 | TIM2 PA0/PA1 / GP0–1 |
| Y | PA9 CH2 / GP9 | PB8 / GP13 | TIM3 PA6/PA7 / GP6–7 |
| Z | PA10 CH3 / GP10 | PB9 / GP14 | TIM4 PB6/PB7 / GP11–12 |

USART2 is PA2 TX / GP2 and PA3 RX / GP3, 115200 8N1. Do not enable flow
control (PA0/PA1) or synchronous clock (PA4). PA4 / GP4 marks tracking error;
PA5 / GP5 marks a corrective change to the planned action, including suppression
of a planned pulse. SWD remains PA13/PA14 / GP16–17. No timer or USART2 remap
is selected. Keep TIM1 complementary outputs and break disabled (partial
remap conflicts with PA6/PA7 and PB0). Keep competing USART1 remap and I2C1
off PB6–PB9; TIM4 CH3/CH4 remain disabled. The A-first `00, 01, 11, 10` cycle
increases each encoder counter in mode 3, with A in bit 0 and both input
polarities non-inverted. These are configuration checks, not simultaneous
silicon qualification.

The [controller](../targets/stm32f103c8/cnc/controller.c) accepts modal G0/G1,
absolute XYZ in millimeters at 100 steps/mm, feed in mm/min, and `;` comments.
The queue is eight segments deep. Incremental interpolation uses a common
segment duration with a per-axis phase accumulator. The experiment assumes one
encoder count per STEP. It uses a two-count tracking band during motion, exact
count correction after the queue drains, and a 20-slot correction cooldown.
It does not implement lookahead, junction blending, homing, or machine safety.

The [SRAM front end](../targets/stm32f103c8/cnc/main.c) separates preparation
from start. It has a preloaded program mailbox and a live USART2 input path
with single-byte line status (`K`, `.`, `E`, `Q`). It targets a 100 us control
slot and a 1 MHz TIM1 timebase. Each STEP channel has its own compare register
and pulse state, with 20 us DIR setup, 20 us STEP high, and at least 10 us DIR
hold as design targets. Compare deadlines use 16-bit modular arithmetic; idle
channels are forced inactive so a stale compare cannot toggle at rollover.
These widths and rollover behavior have not been measured. Queue overflow,
UART errors, missed slots, and missed compare deadlines stop the target run.

## Reproduce offline

```sh
cmake -S tests -B build-tests
cmake --build build-tests --target probe_cnc_tests probe_cnc_emu_check_tests
build-tests/probe_cnc_tests             # native one-axis smoke and fixed missed-step reproduction
build-tests/probe_cnc_tests stress      # native three-axis parser/planner queue stress
build-tests/probe_cnc_emu_check_tests   # Cortex-emu encoder regression and counter-level closed loop
make -C targets/stm32f103c8/cnc OUT_DIR="$PWD/build/cnc"
```

The [plant](../firmware/analyzer/cnc_plant.c) is portable fixed-point C. Each
axis keeps accepted driver commands, delayed motion goals, shaft, and emitted
encoder count separately. Delay is in plant ticks, position uses 256 units per
encoder edge, and acceleration and velocity are in those units per tick squared
and per tick. Velocity is limited to one edge per tick. A disturbance window can
reduce acceleration, brake to a stall, discard seeded STEP requests, or drop
encoder edges without advancing the electrical phase. A dropout can permanently
separate shaft and encoder positions. The plant does not timestamp pin edges.

The native smoke runs `G1 X0.12 F600` nominally and with seed 42 and a 100%
missed-step window at plant tick 10 for one tick (one tick driver delay).
Both finish at X=12 encoder counts; only the disturbed run needs an extra STEP.
The queue stress runs 400 short coordinated lines with unequal distances and
reversals, ending at 0/0/0 with no queue or plant overruns. This drives the
parser directly, not via UART, and its simulated ticks are not measurements.

Before the encoder fix, `SMCR.SMS=3` did not inhibit the internal counter
clock; the same Gray cycle produced `96, 192` on TIM2/TIM3/TIM4. The regression
now checks every edge and reports `4, 0` for each timer. The plant and native
controller also close the loop through the modeled counters: X=12 with zero
nominal corrections and one missed-step correction. This is a counter-level
replay, not execution of the SRAM image or cycle-accurate STEP/DIR replay.
The native tests cover encoder modes 1-3 on STM32F103 TIM1-TIM4, including
AFIO remaps (some require larger packages than the C8 fixture), polarity,
direct and crossed capture, TI1 XOR, all 16 filter settings, and selected
clock-divider, prescaler, preload, rollover, repetition, and reset cases.
This is not coverage for high-density TIM5/TIM8 or other STM32 families.
Timer DMA and full trigger-network behavior are not qualified by this test.
Physical tolerances are not established.

## Gate for physical testing

The existing [stimulus path](../firmware/analyzer/stimulus.c) limits drive jobs
to 8 ms and requires [full-bank receiver locks](../firmware/swd/master.c).
The latter cannot coexist with STEP, DIR, markers, or TX as outputs. Do not
weaken the generic stimulus guard or run a host-timed feedback loop.

The [dedicated runner](../firmware/analyzer/cnc_run.c) only drives selected
complete GP0/1, GP6/7, or GP11/12 pairs. It checks the same cooperative Master
SWD session, receiver configuration locks and modes, flash lock, passive pads,
and the NRST level. It fences SWD and DAP reconfiguration while active. It
releases on fault, stop, disconnect, lease expiry, 250 ms status silence, or a
fixed run deadline. The 20 ms hardware watchdog is fed only while both the
foreground and the 100 us alarm callback make progress. Physical release
latency, worker-stall reset, and asynchronous target-reset coverage have not
been measured. GP3 remains an input on the probe; no UART transmitter is wired
into this runner.

Wire commands: `0630` starts with a little-endian encoder mask (`u16`), run
duration in microseconds (`u32`), and X STEP ordinal to miss (`u32`, `ffffffff`
for none). `0631` reports fault bits, buffered trace entries, X/Y/Z STEP
counters (all `u32`), and running (`u8`); an active status request refreshes
the host deadline. `0632` drains up to seven entries of timestamp in us
(`u32`), pin bitmap (`u16`), changed bitmap (`u16`). `0633` stops. Fault bits
are `1` trace/capture, `2` STEP/DIR, `4` late plant, `8` plant queue, `16`
authorization/host silence, and `32` release verification.

On the attached bench, `32dcf3bc2b70f70d134008a4` passed the profile installer
and static refusal/release checks. `4392907c206a6f668cdee84e` was the earlier
foreground-tick build that failed before the first STEP (fault `4`). The
hardware-alarm build passed that point but failed the IRQ timing gate at the
first STEP. PIO sampled the same run at 1 MHz and measured 20 us DIR setup
and a 20 us STEP high while the IRQ timestamp interval was 14 us. Treat those
IRQ intervals as unqualified for timing, and do not lower the gate just to
pass. See [compact physical evidence](../evidence/stm32f103/profile-a-cnc-first-failure-20261205.json).

Reproduce the static preflight and the current nominal timing failure using
one bench owner and an installed matching connected build:

```sh
node host/cli/cnc-safety.js --serial 06CA3118C2203560
make -C targets/stm32f103c8/cnc OUT_DIR="$PWD/build/cnc"
node host/cli/cnc-smoke.js --serial 06CA3118C2203560 --image build/cnc/cnc.bin --output build/cnc/smoke-repro.json
```

Qualify a nominal/disturbed one-axis pair first. In the RP2350 time domain,
record the first disturbance-induced valid encoder edge, the separate error
marker edge, and the first STEP/DIR difference relative to the nominal trace.
Account for suppressed pulses separately. Only then qualify concurrent routes,
pulse width, DIR setup/hold, rollover, and streamed multi-axis sweeps with
held-out seeds. Keep the first failure's program, seed, plant settings, and raw
capture together. There is no physical stress or single-failure replay command
until this runner and a physical failure fixture exist.

After recovery, the exact observer was checked over ordinary SWD on serial
`06CA3118C2203560`; request/ack were `2/2`, flash control was `0x80`, and there
were no driven data pins or outputs reported.