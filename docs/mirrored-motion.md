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
and PA0–4 modes at acquisition. SWD runs at 5 MHz. The fixture
requires a low baseline before each run, and holds its final output until
the host clears the request. The runner checks the UID and release of D0–4.
Use a free board. Programming replaces up to the first four flash pages.
The test removes its RAM Module and clears its receiver grant and policy.

## Reproduce

Build the probe as in modules.md with PROBE_BUILD_ID=stream5.
Use the Wicro checkout with the STM32 programmer dependency installed.
The following commands run from the repository root.

```sh
node modules/tests/program-a2.mjs SERIAL UID WICRO --write-profile-a2 mirror
node modules/tests/mirror.mjs SERIAL UID 300,500 300,500,700,-1 300,6000
node modules/tests/mirror.mjs SERIAL UID 300,300000,0,1,1,1000,640 300,300000,0,-1,1,1000,640
node modules/tests/mirror.mjs SERIAL UID 110,20000,0,1,10 100,20000,0,1,10 300,500,800,1,40,1
node --test host/tests/module-emu.test.js
```

Each case is period_us,feed[,load,sign,width_us,trip_counts,count]. Defaults
are load 0, sign +1, width 40 trip 100 and count 80. The paired runner accepts 16–640 counts and
up to one second of planned motion. Keep a batch within the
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
resolution. A move spans at most 20 mm, 60 seconds and F300000. Wait for
idle between blocks. Responses are ok or error. Send ? for state, command,
encoder and peak following error in counts. In reverse the runner writes
the same ASCII block into the target SRAM mailbox over SWD before START.
The STM32 parses it locally. Neither path streams timed steps from the host.

## Model and observables

Both controllers use the same fixed-point minimum-jerk position law
10u³ − 15u⁴ + 6u⁵ for normalized time u. Velocity and acceleration
vanish at both endpoints. F sets peak speed. Duration is 1.875 times
distance divided by peak speed. Pulses occur at half-count crossings.
Each block starts and ends at rest without lookahead. The RP2350
computes crossings in batches before starting the block and submits one
PIO waveform. DMA receipts give the command position. The STM32 uses
TIM2 compare toggles and DMA. Both enforce minimum high and low times,
stretching the trajectory when necessary. At width 1 µs the ceiling is
500 kHz. Planning delay is excluded from relative phase measurements.

The drive integrates position and velocity in 100 µs increments. The
acceleration demand is half the position error minus velocity, clipped to
±3000 millicounts/ms². Drag opposes velocity up to load. This is a
numerical model without measured motor constants. The STM32 plant emits
at most one Gray transition per integration update. The RP2350 plant
schedules intermediate Gray states over the callback interval using DMA.
The resulting encoder bandwidth and lag are asymmetric. Following error
is sampled, so a peak between observations can be missed. Trip response
includes observation latency and a hold already in progress.

The STM32 captures both polarities with TIM2 input capture and DMA
(1 µs nominal tick, HSI and PLL). In reverse, RP2350 PIO timestamps
physical edges at 0.25 µs resolution and DMA stores them. The runner
requires the actual rise trace for a pass. Scheduled compare times
supply an additional diagnostic and the local reference for encoder lag.
The STM32 records up to 1024 rises and 1024 encoder transitions.
See [Module streaming](modules.md#timed-digital-output-and-capture).

## Profile A2 results with stream5

The STM32 image read back as 3356 bytes, SHA-256
`99ec35a88c7a59daad2ea815dc9fee512815d9bc87aeebfc56f4384e09075da9`.
At 300 µs callbacks, five consecutive positive 640-count pairs and a
negative pair completed with exact endpoints and legal Gray transitions.
A further positive pair at F300000 gave the following measurements.

| 6.40 mm, nominal 2.4 ms block | RP2350 controller | STM32 controller |
| --- | ---: | ---: |
| Measured central 64 intervals | 500000 Hz | 498054 Hz |
| Maximum absolute phase relative to first rise | 9 µs | 9 µs |
| Maximum residual after fitting clock rate, rounded up | 1 µs | 1 µs |
| Peak following error | 633 counts | 635 counts |
| Maximum encoder lag | 63470 µs | 33625 µs |
| Encoder transitions including reverse | 640 | 702 |
| Overshoot | 0 counts | 30 counts |

Both reported zero pulse backlog. The trip threshold was deliberately
raised to 1000 counts. These are burst limits. At peak speed the simulated
axis fell more than 6 mm behind. At F500 with 80 counts each controller
reported only two counts of peak error. With load 800 and a one-count
threshold both tripped at two counts, after five and four pulses respectively.

## Low-speed repeat, 2026-12-13

On probe `06CA3118C2203560` (`stream5`) and STM32 UID
`0037001f3034310842313039`, the two commands below each ran both controller
roles on the Profile A2 digital-model fixture:

```sh
node modules/tests/mirror.mjs 06CA3118C2203560 0037001f3034310842313039 300,500
node modules/tests/mirror.mjs 06CA3118C2203560 0037001f3034310842313039 300,500,0,-1
```

Both positive and negative 80-count cases completed exactly in both roles.
Each reported zero invalid transitions, reverse steps, backlog, alarms, or
errors; peak following error was 2 counts. Receiver-observed high times were
39–40 us. Nominal-rate diagnostics ranged from 829 to 835 Hz; fitted phase
residuals were 3–4 us. The requested clocks are not independently calibrated,
so these are repeatability observations, not absolute timing qualification.

Read-only postflight matched the STM32 image hash
`99ec35a88c7a59daad2ea815dc9fee512815d9bc87aeebfc56f4384e09075da9`, found
the mailbox idle, flash and PA2/PA3 GPIO locks intact, receiver policy clear,
default SWD routes restored, and D0–D4 plus D11 passive. Neither case used
D11/GP11/PB1, so the moved Profile A2 route remains unqualified.

The two clocks differed by roughly 0.4% in the burst. A short eight-period
gate can report 533333 Hz through quantization. Prefer centerHz64.
The 1 µs STM32 receiver could report zero for a 1 µs high. Minimum-width
compliance there is inconclusive. The fit is a relative diagnostic and
does not establish calibrated absolute accuracy.

At F20000, 80 counts and width 10 µs, a callback sweep passed both roles
down to 110 µs. Periods of 100, 90, 80 and 60 µs failed. At 150 µs both
roles also passed an 80-count F300000 burst. These are individual trials,
not guaranteed scheduling bounds. The runner adds time for planning and
trace export at long callback periods. With that allowance both roles
passed at 2000 µs and 640 counts at F300000. The RP2350 controller
passed through 5000 µs. As receiver it reported sample faults at 2500,
3000 and 5000 µs. Depending on alignment, the 1280-edge train can lap
the 1024-entry input ring between reads. A subsequent 300 µs F500 pair
passed. After cleanup the output mask was zero, the receiver policy was
clear and D0–4 were passive.
