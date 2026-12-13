# Mirrored single-axis timing qualification

Use only the Profile A2 bench loop. Both ends are digital models. This
workload has no motor power stage, limit switches or machine safety logic.
It must not be used to drive a machine.

| Wire | RP2350 controller | STM32F103 controller |
| --- | --- | --- |
| D0 ← PA0 | Encoder A | PUL |
| D1 ← PA1 | Encoder B | DIR |
| D2 → PA2 | PUL | Encoder A |
| D3 → PA3 | DIR | Encoder B |

Positive DIR is high. PA2 and PA3 remain locked pull-down inputs in both
roles. The receiver policy verifies the F1 identity, flash lock, GPIO lock
and PA0–4 modes on every publication. SWD runs at 5 MHz. The fixture
requires a low baseline before each run, and holds its final output until
the host clears the request. The runner checks the UID and release of D0–4.
Use a free board. Programming replaces up to the first four flash pages.
The test removes its RAM Module and clears its receiver grant and policy.

## Reproduce

Build the probe as in modules.md with PROBE_BUILD_ID=mirror-grid.
Use the Wicro checkout with the STM32 programmer dependency installed.
The following commands run from the repository root.

```sh
node modules/tests/program-a2.mjs SERIAL UID WICRO --write-profile-a2 mirror
node modules/tests/mirror.mjs SERIAL UID 600,500 600,500,700,-1 600,1500
node modules/tests/mirror.mjs SERIAL UID 600,10000 600,500 600,500,800,1,40,1
node --test host/tests/module-emu.test.js
```

Each case is period_us,feed[,load,sign,width_us,trip_counts]. Defaults
are load 0, sign +1, width 40 and trip 100. Keep a batch within the
30-second cooperative session. Results are JSON lines on stdout. Paired
differences on stderr subtract the STM32 controller result from the RP2350
controller result. Exit 1 flags any incomplete count check, including
deliberate overflow and trip cases. An exact endpoint is insufficient to
qualify the trajectory. Check backlog, phase and following error separately.

## Module interface

Build modules/examples/mirror.json for the probe address. Use the same
bindings in both roles, in0=0, in1=1, out0=2, out1=3. Set controller to
1 or 0 at startup. Changing that role during a run faults the Module.
Other parameters are load, width_us and trip. A controller trip latches,
inhibits further pulses and requires a restart. A driver alarm is telemetry.
Only the controller can stop issuing commands.

The RP2350 controller reads the Tunnel VCP. Send uppercase ASCII, e.g.
`G21 G90 G1 X0.80 F500` followed by LF. CRLF also works. A block must
include G1, X and a positive integer F in mm/min. G21, G90 and G91 are
optional, block-local, defaults are mm and absolute. X has 0.01 mm
resolution. A move spans at most 20 mm, 60 seconds and F60000. Wait for
idle between blocks. Responses are ok or error. Send ? for state, command,
encoder and peak following error in counts. In reverse the runner writes
the same ASCII block into the target SRAM mailbox over SWD before START.
The STM32 parses it locally. Neither path streams timed steps from the host.

## Model and observables

Both controllers use the same fixed-point minimum-jerk position law
10u³ − 15u⁴ + 6u⁵ for normalized time u. Velocity and acceleration
vanish at both endpoints. F sets peak speed. Duration is 1.875 times
distance divided by peak speed. Pulses occur at half-count crossings.
Each block starts and ends at rest without lookahead. Under saturation
the generator retains overdue steps and stretches the move. The RP2350
can publish one transition per callback, hence at most one pulse per two
callbacks. Its requested width is quantized by callback and publication time.

The drive integrates position and velocity in 100 µs increments. The
acceleration demand is half the position error minus velocity, clipped to
±3000 millicounts/ms². Drag opposes velocity up to load. Position rounds
to encoder counts and Gray output advances at most one transition per
update. The RP2350 batches PIO input edges at 4 µs resolution and applies
the batch before integration. The STM32 polls continuously. These different
sample and publication delays are part of the measured feedback loop.
This is a numerical servo model without measured motor constants.

The STM32 records up to 256 rising edges and 256 encoder transitions in
SRAM using TIM2 at nominal 1 MHz from the internal oscillator and PLL.
The host solves the half-count crossings independently by bisection.
Phase residuals are relative to the first rise, excluding startup latency.
peakHz8 uses the shortest eight consecutive pulse intervals. maxLagUs
pairs each encoder edge with its same-index pulse for monotone moves.
following is the controller peak absolute count difference. backlog counts
overdue pulses at emission. The RP2350 additionally reports callback
jitter and execution time. Its lag_or_period result is pulse backlog as
controller or minimum captured period as driver.

## Physical measurements

Profile A2, RP2350 mirror-grid (scheduler b517623), STM32F103 at nominal
64 MHz, 2880-byte image SHA-256
5302583c27db579e218234d39dcc39780fedc1355840ccade7ae861b50f0b525.
Each case used 80 pulses (0.80 mm). The table shows individual runs with
600 µs callbacks and 40 µs requested width. Each pair lists RP2350 first,
then STM32 as controller. Peak rates are local eight-interval estimates,
not sustained throughput. Times use nominal microseconds.

| F | Peak pulses/s | Worst phase residual | Peak following counts | Worst feedback lag |
| ---: | ---: | ---: | ---: | ---: |
| 500 | 838 / 833 | 564 / 14 | 2 / 3 | 2178 / 2773 |
| 750 | 839 / 1248 | 16993 / 5 | 3 / 4 | 2186 / 2736 |
| 1000 | 839 / 1665 | 31175 / 9 | 2 / 5 | 2172 / 2757 |
| 1500 | 840 / 2498 | 49417 / 6 | 3 / 18 | 2168 / 10437 |
| 2400 | 839 / 4002 | 64651 / 4 | 3 / 37 | 2179 / 22052 |
| 5000 | 840 / 8333 | 79645 / 4 | 3 / 58 | 2182 / 34481 |

- Five paired runs at 575,520 completed without lost counts or pulse
  backlog. Peak following error was three counts on each side. RP2350
  phase residual maxima were 426–452 µs, STM32 9–10 µs. A 545,550 pair
  completed, but at 550,540 only two of three pairs completed. At 540,
  525 and 500 µs both roles stopped at startup in the final sweep.
  Use 600,500 as a starting point with additional scheduling margin.
- At 600,500,700 peak lag increased to 4701 / 4983 µs. The negative
  direction case ended at −80 counts on both chips. At 600,500,800,1,40,1
  both controllers tripped at two counts of error and emitted four pulses.
  Minimum high intervals were 584 / 43 µs. An earlier build truncated
  the final pulse. The regression checks completion of that interval.
- With STM32 generating, F5000 completed three times at 8333–8342 Hz
  peak. F5500 completed twice in three attempts. F6000 overflowed capture
  three times. At F60000 with 8 µs requested width STM32 reached a short
  45198 Hz burst with 32 pulses overdue and RP2350 capture overflow.
  The subsequent 600,500 pair completed. These are overload observations.
  At F5000 the RP2350 controller itself had 66 overdue pulses despite
  finishing with exact feedback. A low following error alone hides this.
- The timer tick is 1 µs. In the table runs maximum STM32 polling gaps
  were 6–10 µs. PIO capture resolution is 4 µs. The internal oscillator,
  register-write delay and polling phase are uncalibrated. Absolute timing
  tolerances remain inconclusive. The two clocks are independent. The
  evidence covers short moves and workload-specific stress, not endurance.
- 182 host tests and 26 native tests passed. Hardware teardown verified
  D0–4 passive, no receiver policy, zero output grant and normal SWD routes.
