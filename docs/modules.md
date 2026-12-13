# Programmable HIL Modules

## Implementation checklist

Baseline 4909214 and Cortex-emu 39758063. ABI 1 passive capture, ABI 2 timed
operations and ABI 3 sampled, edge and experimental mixed GPIO packages retain
their command numbers. The ABI 3 timed service is gated for offline tests.
The separate motion and analyzer engines own PIO and DMA. Their timing evidence
does not qualify Module GPIO. Core 1 diagnostics and flash coordination share
the existing worker. The bench library supports named packages and fixture
records in provisioned builds. The legacy store cannot save these images.

- [x] ABI 4 C/C++ build, validation, inactive installation, named bench storage
  adapter, pin binding, lifecycle, periodic, sampled event and finite modes.
- [x] Core 1 callbacks, renewable leases, live integer transactions, messages,
  event batches, metrics, and bounded Tunnel queues.
- [x] Scenario A on RP2350A without pins. The 5 ms counter test renewed a
  500 ms lease every 100 ms. At tick 291 it reported a 28 us maximum step,
  169 us maximum scheduling delay and 229 dropped records. Revision 1 applied
  at tick 270. STOP reported release after 292 steps with zero overruns.
  These are observations of a single run. Physical timing uncertainty is unknown.
- [ ] Extend Tunnel and differential tests to longer runs, faults and sweeps.
- [ ] Hardware-timestamped drivers, bus peripherals and multi-resource planning.
- [ ] Full parameter types, scheduled sequences, critical event retention,
  independent timing qualification, long soaks and target comparison.

## Build and verification

Use a fresh build directory and set PICO_SDK_PATH to a Pico SDK with TinyUSB.

```sh
cmake -S . -B build-modules -G Ninja -DPROBE_PROFILE=blackpill-connected -DPROBE_HIL_EXPERIMENTAL=ON -DPROBE_SYSTEM_WATCHDOG=ON -DPROBE_BUILD_ID=modules4
cmake --build build-modules -j8
cmake -S tests -B build-tests -G Ninja
cmake --build build-tests -j8
ctest --test-dir build-tests --output-on-failure
npm --prefix host test
node modules/tests/board.mjs SERIAL
```

The board test replaces the inactive RAM image. Use only a free probe.
26 native/replay tests and 162 host tests passed. The linked test firmware
used 281252 bytes of BSS, including 8192 bytes for the worker stack. The
64 KiB code and 16 KiB data limits preserve the common loader layout and
staging area. Different capture sizes and persistence options change headroom.

## Module authoring

Use modules/examples/counter.json and counter.c as a template. Run
`node host/tools/build-module.mjs MANIFEST OUTPUT LOAD_ADDRESS` with the
address returned by `await probe.modules.capabilities()` in an authorized
session. Sources and optional libraries are relative to the manifest. GNU
Arm GCC/G++ targets Thumb M33 with software floating point and libgcc.
Constructors, dynamic linking and runtime relocations are unsupported.
Individual frame reports cannot establish worst-case stack use. Declare
1–4096 bytes and budget call depth yourself. The package embeds names,
directions, i32/u32 bounds, stack requirement and Tunnel flag. The report
contains the package SHA-256. CRC detects payload corruption, not provenance.

**Only execute trusted code.** Modules run privileged without MPU isolation.
The calling core waits for the worker. A stalled callback can block USB and
STOP until watchdog reset. The alarm inhibits granted outputs at the cutoff.
Reboot recovery depends on the system watchdog build option.

```js
await probe.safety.observe(5000);
try {
    const image = await probe.modules.install(bytes);
    const run = await image.start({periodUs: 5000, renewMs: 500, parameters: {increment: 1}});
    try {
        await run.patch({values: {increment: 2}});
        console.log(await run.metrics(), await run.drain());
    } finally { await run.stopAndVerifyRelease(); }
} finally { await probe.safety.release(); }
```

GPIO requires the pre-existing cooperative session, runtime routing and
receiver checks. Map endpoint names to D0–D15 by number in bindings.
Bit i in inputs, changed and outputs corresponds to endpoint i in the
manifest. Outputs start low and release to passive. The service table
in modules/include/module.h is valid during synchronous calls only.
ABI 4 Modules may use `module_gpio_read(context, port, &level)` and
`module_gpio_write(context, port, level)` for logical endpoint IDs. They do
not take GPIO or D-channel numbers. Check each helper result: it validates
the negotiated `MODULE_LOGICAL_GPIO` feature, context size, endpoint range,
and endpoint direction. The extension appends endpoint metadata to the
size-tagged context; existing context fields and existing Module binaries
remain unchanged. The digital example demonstrates this interface.
INIT and START precede the first STEP. STOP, RESET and DESTROY run after
output inhibition. Use mode once, finite with durationUs or iterations,
or renewable with explicit renewMs below the session watchdog. Zero limits
are unbounded within the authorization. eventOnly gates STEP on sampled
changes, messages, serial input and patches after tick zero. Tick counts
scheduled sample intervals. A missed full interval terminates execution.

A patch submits a full vector with an expected revision. One can be pending.
Tick and absolute timeUs are optional earliest boundaries. Read appliedTick
and appliedUs from metrics to confirm application. Type 0 events identify
revisions. The FIFO retains the oldest 64 records, drops new records on
overflow and reports cumulative loss. Drain up to 31 per request or iterate
run.events(). Sequence numbers wrap at 32 bits. Timestamps use 64-bit probe
microseconds. The two 512-byte Tunnel FIFOs discard buffered bytes on
disconnect. Tunnel ownership conflicts with loopback. Master disconnect
ends the run. Use probe.modules.storage for the existing bench library.

An active digital run can change physical GPIO bindings with
`await run.rebind({bindings: {sense: 4, drive: 6}})`, or with a new planner
result via `run.rebind({plan})`. The per-run route generation rejects stale
updates. Firmware acquires and validates the replacement route before
committing it; on candidate failure it attempts to restore the prior route.
Module memory, parameters, results, logical output latches, queues, and tick
state are not reinitialized. Inputs are sampled into a new baseline, so the
route change itself does not create logical `changed` bits. Rebind is accepted
only before the next scheduled Module update. Old outputs are inhibited and
released to passive during acquisition. After receiver validation, preserved
logical output latches are published on the new route before commit. The
result reports `routeRevision`, `releasedAtUs`, `activatedAtUs`, and the
measured `acquisitionGapUs`. The transition still has an acquisition gap and
no gapless or physical timing guarantee.
`await run.routeStatus()` reads back the current generation and physical
GPIO bindings. If the rebind reply is lost, the SDK attempts this readback to
reconcile its local route before rethrowing the transport error.

Use partial numeric bindings to move only selected endpoints. To restart,
`const next = await run.rebind({bindings, preserveState:false})` preflights
the new route, stops and verifies release, then starts the installed Module
again using current SDK parameter values and the original run limits.
A failed cold start leaves the old run stopped. Warm switching preserves
application memory and supports `applyAtTick` or `applyAtUs` with
`timePolicy:"freeze"`. Poll rebindStatus(token) for scheduled results.

GPIO 0–15 are available under the current board envelope. Firmware with
idleStream can migrate a quiescent pair and associated input capture.
Standalone capture uses captureMigration. Peripheral migration requires idleDevices and a quiescent boundary.
See [transaction details](io-routing.md#digital-route-transactions-after-b379b9c).
Firmware still enforces the active runtime
pinout, receiver policy, GPIO lease, watchdog, and cutoff. Host board/target/
fixture profiles are not yet approved or identified by the firmware.
`probe.modules.routeCapabilities()` reports this firmware route envelope;
its unit-test flag does not imply silicon qualification. Pass the returned
record to `planIO` as `routeCapabilities` to constrain host planning.

## Reference models and portable replay

Checkpoint 8d4fd68 introduced the runtime. Use replayModule from
host/src/module-emu.js with the pinned Cortex-emu WASM, image bytes,
periodUs, parameters and a trace of logical inputs, patch, message or rx
bytes per sample. It executes the packaged Thumb code on generic M33 with
a synthetic clock and service calls, recording frames and events. It does
not simulate RP2350 USB contention, queue overflow or interrupt timing.

- [x] Run `node --test host/tests/module-emu.test.js` for sampled feedback,
  axis edge backlog, fragmented serial commands and binary registers.
  The axis model emits at most one Gray transition per sample, reports
  backlog and uses Q10 position. No hardware interpolation is claimed.
- [x] Scenario D and part of H. `node modules/tests/tunnel.mjs SERIAL`
  observed a controlled module error and successful subsequent run on
  RP2350. Master changed feed override from zero to 100 while the Tunnel
  moved X and Y to 1 mm. Feed hold, reset, invalid command and virtual
  homing passed. The controller accepts uppercase G0/G1, G20/G21, G90/G91,
  XYZ, F, $H, ?, !, ~ and Ctrl-X. Its eight buffered moves use dominant-axis
  feed and sample quantization. It has no junction acceleration model.
- [x] Scenario G. `node modules/tests/differential.mjs SERIAL` ran the same
  thermal PID image on M33 WASM and RP2350. All 21 records agreed exactly
  on tick, revision, type and value over 200 steps at 5 ms including the
  tick 100 disturbance. Final temperature 59092, sensor 59002 (millidegrees)
  and power 620855 (millionths). No dropped records. Module SHA-256
  f6ec44ca8f373d5708cb1657c96186b3752e4fda05839af7c0dfe1cd95448eeb.
- [ ] Extended physical feedback for scenarios B and C, hardware
  fault containment and serial disconnect stress still require qualification.

## Experiments and operator interfaces

Checkpoint 11d4afb added M33 replay and the first reference devices.
After `npm --prefix host run build:browser`, serve host/dist locally.
The Web Serial panel installs trusted packages inactive and exposes
bounded integer controls, start, live patch, monitoring and stop for
pin-free runs. Opening Master from another process interrupts ownership.
Use the same CLI session to monitor and send preconfigured updates.

```sh
node host/cli/cortex-probe.js modules build modules/examples/counter.json counter.module
node host/cli/cortex-probe.js modules validate counter.module
node host/cli/cortex-probe.js modules plan counter.module run.json
node host/cli/cortex-probe.js modules install counter.module
node host/cli/cortex-probe.js modules monitor run.json
node host/cli/cortex-probe.js modules remove
```

Build queries the attached probe unless you supply an address after the
output name. Use this run.json for a pin-free run.

```json
{"parameters":{"increment":1},"periodUs":5000,"iterations":500,
 "patches":[{"tick":100,"values":{"increment":3}}]}
```

The optional Wicro builder uses a separate local checkout with cached
LLVM WASM. Run `node host/tools/wicro-module.mjs WICRO MANIFEST OUTPUT ADDRESS`.
It supports source-only modules without external runtime helpers. GNU
Arm remains necessary for examples requiring libgcc. The Wicro counter
passed WASM replay and 20 RP2350 steps at increment 5, final count 110.

An offline scenario references a package relative to the scenario file.

```json
{"image":"counter.module","periodUs":5000,"parameters":{"increment":1},
 "trace":[{},{},{},{}],"assertions":[{"field":"count","max":30}],
 "search":{"field":"increment","low":1,"high":20},"axes":{"increment":[1,4,6]}}
```

Run `node host/cli/cortex-probe.js hil discover scenario.json` for a
monotonic integer search. The example passed at 5 and failed at 6.
The search greedily removes trace segments while preserving the failing
assertion. Save the reproduction object alongside the scenario and use
`hil replay` to verify its hashes and result. Use `hil sweep` for a Cartesian
grid or set random, budget and seed for sampling with replacement.
`hil report scenario.json PREFIX` writes CSV, JUnit, VCD and Markdown.
A missing value or an uncertainty interval crossing a limit cannot pass.
`hil compare` compares a second Module specified by candidate, or accepts
a firmware object with baseline and candidate ELF paths, profile
stm32f103c8 and an experiment matching host/src/firmware-regression.js.
These modes compare images offline without flashing targets.

- [x] Scenario E integer boundary, witness reduction and deterministic replay.
- [x] Scenario F offline firmware regression. The ADC publication fixture
  distinguished expected 1501 from 701 in the regressed candidate.
- [x] 168 host tests passed. Browser startup checked at 400 and 1280 px.
  Physical Web Serial use and wired target campaigns remain untested.

## Closed loops and recovery

Checkpoint 83ee120 added campaigns and the operator interfaces.
The closedLoop adapter in host/src/module-loop.js accepts a target ELF,
profile and logical port bindings. It advances the target from reset by
one sample interval using the previous Module output, then samples target
GPIO and executes the M33 Module. The fixture uses a mailbox to pace
target polling. Digital net resolution is sampled and assumes correctly
configured I/O. There is no electrical or sub-period timing model.

- [x] Scenario B in Cortex-emu. STM32F103 firmware waited for A/B feedback,
  delayed its next STEP under load, then reached eight counts with zero
  final tracking error after load removal.
- [x] Scenario C in Cortex-emu. STM32F103 gated sampled PWM using a
  hysteretic digital sensor. With a cooling disturbance at tick 100,
  temperature stayed in 45000–52000 millidegrees from tick 120 to 199.
  Run both with `node --test host/tests/module-emu.test.js`.
- [x] `node modules/tests/recovery.mjs SERIAL` reached 6401 steps across
  32 seconds at 5 ms, including 6337 dropped records and 64 retained.
  Expiry stopped the next run after 50 steps. Emergency STOP, Master close
  and a fresh ten-step counter passed on the RP2350 without external pins.
  No physical output or forced watchdog reset was tested.

## Profile A2 and hardware timestamps

Checkpoint 9f18330 established virtual feedback and renewal evidence.
The modules4-edges build adds an optional `"edges": true` manifest flag.
One to four inputs each use one synchronized PIO state machine and joined
eight-word RX FIFO. No DMA is required. Each callback receives at most
64 module_edge records, ordered within that batch by offset then port.
Offset zero is the initial level. Later offsets are 64-bit microseconds
from the PIO start, with 4 us resolution. A FIFO stall or software
overflow ends the run with overflow. No cross-batch ordering guarantee
is made. The program counter exhausts after about 4 h 46 min, so the
stream expires conservatively at that boundary. The session can renew
without restarting the stream. Observe sessions can bind mapped inputs
only. A single output requires cooperative access and a receiver grant.

Use the Profile A2 fixture only. The programmer checks UID, flash capacity
and protection before replacing the first 1 KiB page. It verifies readback
and the locked receiver pins before running tests. All tests leave the
target waiting for a mailbox request. Use the actual serial and UID in
Wicro word order. The script requires the explicit write flag.

```sh
node modules/tests/program-a2.mjs SERIAL UID WICRO --write-profile-a2
node modules/tests/profile-a2.mjs SERIAL UID capture
node modules/tests/profile-a2.mjs SERIAL UID stop
node modules/tests/profile-a2.mjs SERIAL UID feedback
node modules/tests/profile-a2.mjs SERIAL UID fault
```

- [x] RP2350A 06CA3118C2203560, STM32F103 0037001f3034310842313039,
  target SHA-256 c2e3d6d197a91ac409503e61cd1567f50fde0d49b6011853b1e0fe8edafe8b6a.
  Verified 564 bytes and flash lock. PA2/PA3 locked as pull-down inputs.
  The probe used SWD at 2 MHz. The A2-specific D11 mapping was unused.
- [x] The same edges Module captured six PA0 pulses and one PA1 direction
  assertion, then ten unrelated PA4 pulses. Measured PA0 high times
  12044–12048 us, setup 10044 us, PA4 high times 3112–3116 us. Both
  observed spans are 4 us. HSI clock error and target loop overhead are
  included. Absolute uncertainty is unknown without an independent
  timebase. No timing-limit pass is inferred from these counts.
- [x] Physical B at 5 ms, 200 samples. Load changed at tick 72. All eight
  pulses acknowledged via PA2/PA3, final error and backlog zero. Maximum
  scheduled-to-publish service time 1399 us, no missed periods.
- [x] Physical C at 5 ms, 260 samples. Disturbance applied at tick 130.
  Target reported 40 heating samples and 50 sensor assertions. Sampled
  digital feedback only. No calibrated analog output.
- [x] Physical H. STOP after 15 active samples and an explicit callback
  error after 11 active samples both released the GPIO drivers and
  observers. The next five-step run passed. The runner checks GPIO
  status and disables the output route on exit.
- [ ] Independent cutoff latency, missed edges at saturation, watchdog
  reset under drive and the rest of the A2 wiring remain unqualified.

## Hardware devices

Checkpoint 91dc03d added PIO streaming. The modules4-rx build extends
the ABI 4 context with devices and device_count. Check context size
and service feature bits before using an extension. Up to four device
descriptors can refer to the eight endpoint names. See uart.json,
spi.json and pwm.json in modules/examples. The planner checks direction,
duplicate roles, pin mux and instance collisions. The firmware repeats
validation, claims instances and validates receiver locks before enabling
outputs. Resource use is exclusive per UART, SPI or PWM slice. No DMA
runs for these devices.

- UART takes rx, tx, rate, bits (5–8), stopBits (1 or 2) and parity
  (none, even or odd). RX routes before receiver enable to avoid an
  unmapped low input appearing as a byte.
- SPI takes rx, tx, clock, optional hardware select, rate, bits (4–16)
  and format (mode 0–3). spiPeripheral requires select, uses an external
  clock and reports rate zero. No per-transaction CS hold guarantee.
- PWM takes out, rate and optional format 1 for inverted polarity.
  Write duty in ten-thousandths. Slices start as a group. Updates use
  hardware compare buffering. This service does not provide dead time.
- Each step receives up to 32 words. last_rx_us is the most recent
  software read time. Errors are sticky. Return up to 32 tx words within
  writable capacity. A 64-word queue drains to the peripheral FIFO.
  Overflow sets MODULE_RX_OVERRUN. Stop cancels queued traffic. Leave
  sufficient time for the last word to reach the wire before stopping.
  Offline trace devices accept per-step rx arrays and errors. Replay
  captures tx words and duty without modeling the peripheral clock.

### Profile A2 evidence

The updated qualification image is 932 bytes, SHA-256
2d5412fb7e4d81cbbb6fd30a7b170a8f43dc4575e43d6a3132b37b5ea44f9bce.
Rebuild with PROBE_BUILD_ID=modules4-rx. BSS measured 283724 bytes.
Use the same programmer and profile-a2.mjs commands above with operations
uart, spi and pwm. These use the same locked PA2 and PA3 receivers.

- [x] UART 4800 8N1 passed three consecutive starts with one byte 0xA5
  received on D1, one 0x5A reply observed by the STM32 on PA2, no errors.
- [x] SPI controller mode 0, 10 kHz, eight clocks, TX 0xA5 and RX 0xFF
  on D3/D0 with D2 clock. No select line in this test.
- [x] PWM on D2 at 1 kHz, duty 2500. STM32 TIM2 polling measured a
  997-tick period and 250 high ticks. Its HSI timebase is uncalibrated.
  Absolute accuracy remains inconclusive.
- [x] Repeated capture, feedback, stop and fault on the same build.
  Native 26/26 and host 173/173. Standalone and loopback builds passed.
- [ ] SPI peripheral mode, multi-device physical combinations, saturation
  limits and timing under sustained load require further measurements.
  No I2C bus grant or verified external pull-up network exists on this
  fixture. No calibrated analog output is available.

## Motion and control models

Device support landed in 5b50e32. Run `node --test host/tests/module-emu.test.js`
with GNU Arm and the pinned WASM build. All four models below also use
the normal Module builder. Apply profiles using trace patches or scheduled
live patches, waiting for each revision before submitting the next.

- [x] encoder starts at initial counts. Signed speed is millicounts per tick,
  accel is millicounts per tick squared. Index is high throughout count zero
  modulo cpr. Reversal through zero and the index are covered in replay.
- [x] stepper counts STEP rises with DIR high for positive travel. Angle is
  millidegrees per full step. Travel and backlash are microsteps. The torque
  budget is 1000 less friction and load, divided by inertia and capped by
  accel in milli-microsteps per tick squared. The model stops at the goal,
  rejects steps at stall or beyond travel and signals alarm. It approximates
  missed steps without modeling rotor resonance or winding dynamics.
- [x] motor samples PWM level and direction. The RL winding uses mV, mΩ, µH,
  mA and a shared SI constant in mV per rad/s and mNm/A. Mechanical units
  are µkg m² for inertia, µNm per rad/s for friction, µNm for load and
  mrad/s for velocity. Current and velocity clip at ±100 A and ±1000 rad/s.
  Choose a tick short enough to resolve PWM and electromechanical dynamics.
  Tests cover RL rise, torque, back EMF and drive reversal.
- [x] regulator accepts binary feedback or one normalized message per step.
  Setpoint and PWM duty use 0–10000. Gains are hundredths per discrete step.
  Set kd or both kd and ki to zero for PI or P. Filter weights the new
  error difference in thousandths. Integral clamping and conditional
  integration limit windup. Disturbance adds to error.
- [x] Profile A2 operation regulator with fixed low feedback changed the
  setpoint from 5000 to 2500 at tick 10. The target measured 250 high ticks
  in 997, then 247 in 994 after correcting derivative decay. No overrun or release failure occurred in 70 steps.
- [ ] Physical motion fidelity and absolute timing are unqualified. The
  encoder outputs advance one edge per tick at most. Reject traces with
  nonzero backlog when exact tracking is required.

## Host scheduling and evidence

Checkpoint ff51963 added the four sampled models above. The CLI monitor
continues draining during scheduled changes. Use `await run.sequence(steps,
{timeoutMs:30000, signal})` with an iterable of patch objects. It returns
revision, tick and timeUs for each application. The timeout covers the
whole sequence between host requests. The CLI accepts sequenceTimeoutMs.
Allow a USB round trip and polling delay between requested ticks. The host
rejects missed deadlines. Cancellation stops further submissions. Stop the
run to prevent an already accepted patch from taking effect.

Use `run.on("gap", handler)` alongside drain or the events iterator for
sequence discontinuities. The dropped metric also covers records lost
after the last delivered event. Offline Module comparisons cover device
batches, outputs, serial data, results, events and differences in length.

- [x] On Profile A2 the pin-free board.mjs test applied revisions at ticks
  20 and 50 and ended at count 250. The separate overflow case reported
  229 drops, stopped at 292 samples and reported release.
- [ ] Next priorities include critical event retention, richer parameter
  types, physical campaign automation and an independently clocked timing
  fixture. The wire queue still accepts one pending patch at a time.

## Physical scenario adapter

Checkpoint c062c10 added scheduled revisions and event gaps. Build the
counter for the attached address and use the offline scenario above.
The following commands replace the inactive RAM package, run in observe
mode and remove the test package. Use only a free probe and trusted code.

```sh
node host/cli/cortex-probe.js --serial SERIAL hil live scenario.json
node host/cli/cortex-probe.js --serial SERIAL hil live-sweep scenario.json
node host/cli/cortex-probe.js --serial SERIAL hil live-discover scenario.json
```

The example axes include a failing 6. With axes [1,4,5] all passed on
Profile A2. Physical discovery reproduced the offline boundary at 5/6
with four samples and max count 30. A reproduced failure exits 1.
Unsupported, skipped, infrastructure errors and inconclusive runs exit 2.
Use the reproduction object with hil live to replay against the image hash.

Each trace entry requests one iteration. Only patch is supported after
tick zero. Use parameters for initial values. The physical adapter checks
final results, event counts and named metrics with stat metric. Missing
fields, incomplete traces, overruns or lost events prevent a pass. Timing
bounds require a supplied uncertainty based on the measurement source.
The CLI accepts pin-free and input-only images without Tunnel. It does
not reconfigure the fixture or target. For cooperative tests use the
profile-specific runner with its receiver checks. The Node liveExperiment
function accepts an installed model and scenario in a caller-owned session.
Each case is bounded to five minutes, 100000 samples and 100000 events.

## Verification rollup

- [x] 180 host tests including browser build and 26 native tests passed.
  The Profile A2 probe retains modules4-rx and the STM32 retains the
  qualification image. No persistent Module store was provisioned.
- [ ] Remaining platform work includes independent callback preemption,
  additional parameter representations, prioritized telemetry, hardware
  scheduled quadrature, I2C and analog adapters, browser parity, richer
  controller and plant models, cross-target physical comparisons and
  calibrated latency and endurance testing. The standalone design proposal
  referenced by the task was unavailable for a compatibility review.

## Timed digital output and capture

ABI 4 packages opt in with `"stream": true` and `"edges": true` (feature
`MODULE_STREAM`). Bind the two outputs to distinct pins in logical
order and up to four timestamp inputs. Nonadjacent pairs require the
[splitPair capability](io-routing.md#split-output-pairs-after-45cbcac). Leave context.outputs zero.
On Profile A2 use an explicit receiver policy. Acquisition checks the
receiver registers before first routing. The target must retain that
configuration throughout the lease. Subsequent publications check local
ownership and expiry. Changes inside the target are no longer detected
by repeated SWD reads. Ordinary GPIO publication keeps its existing checks.

During the lease the Module can submit repeatedly without host transactions,
an operation quota or a policy read per word. The service owns the PIO
state machines and DMA channels. It exposes the granted signals only.
The execution deadline, stop, watchdog and cleanup still apply.

* Use services->reserve() to obtain a 4096-word buffer. Retry later on
  NULL. Fill with module_pair(levels, hold_us), then submit(count) once.
  Hold times range from 1 to 178956971 µs. Do not edit submitted words
  until another reservation succeeds. PIO changes both bits together.
  Six cycles at 6 MHz give a 1 µs minimum. Starvation holds the last level.
* pending() uses DMA receipts issued after pin writes, so zero can precede
  the end of the last hold. cancel(idle_pair) discards queued work and
  parks at the next pull. Cancellation is terminal for this run.
* Each input samples every four cycles at 16 MHz. Edge paths have the
  same length as steady paths except one extra instruction on counter
  rollover. Input DMA rings hold 1024 records each. Process edge_count
  entries, then drain() again on a full 512-record batch. This replaces
  the current view. edge_ticks holds 32-bit quarter-microsecond timestamps
  relative to capture start. stream_us reports elapsed capture time.
  A stall or ring lap invalidates capture. Never infer sub-tick precision.
* Host M33 replay models word timing and records frame.transitions between
  callbacks. Replay does not qualify physical clocks or DMA contention.

## Mirrored motion qualification

The [Profile A2 mirrored motion experiment](mirrored-motion.md) supersedes
the earlier fixture state for this bench. The probe now runs stream5
and the STM32 holds the mirrored test image. To return to the original A2
tests, run program-a2.mjs without the trailing mirror argument first.
