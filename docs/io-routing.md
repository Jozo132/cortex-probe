# Logical IO routing for HIL Modules

An ABI 4 Module names its ports in manifest order. A fixture connects
board channels to target pads. The plan resolves each port to a physical
GPIO and the runtime owns that mapping for the run. The same application
image works on compatible routes within the installed ABI and load slot.
This page tracks the migration from ba3f878. Coverage varies by backend.

## Implementation inventory and checkpoints

| Checkpoint | Owner | Verified scope |
| --- | --- | --- |
| b379b9c | firmware/hil/route.h, firmware/macro/runtime.c, host/src/io-routing.js | Separate endpoint order, channel names, GPIOs and target pads. Preserve legacy ABI 4 packets. |
| 45cbcac | firmware/protocol, host/src/modules.js | Run and generation checks, staged and scheduled switching, cancellation and status recovery. |
| 8592e15 | firmware/hil/stream.pio | Atomic arbitrary pin pair, synchronized input capture and unchanged ascending fast path. |
| 746e117 | firmware/hil/stream.c, host/browser, host/cli | Drained low-pair migration, cold restart and transaction controls. |
| 7d41be3 | host/src/module-emu.js | M33 replay with routed trace inputs, GPIO outputs and multiple edge batches. |
| bfbebfa | modules/include, firmware/hil/module_runtime.c | Typed logical ports, notification flags and timestamp migration. |
| 3c04b15 | firmware/hil/devices.c | Idle peripheral handoff, PWM duty retention and frozen tick handling. |
| 00e3a0f | firmware/protocol/dispatch.c | Compare pinout, receiver checks, debug routing and revisions at dispatch. |
| e0e5615 | host/src/io-routing.js | Bounded alternatives with catalogue, resource and timing constraints. |
| 99e3e98 | host/native/module.c | Native Linux M33 backend and WASM comparison. |
| 34f9749 | host/src/module-signals.js | Sampled sources, delayed feedback and passive capture windows. |

### Boundaries

* Board data access, GPIO ownership, SWD grants, analyzer and legacy
  scheduling use the Black Pill D0–D15 data envelope. A host GPIO mask
  can describe GPIO 31. This does not expose onboard, USB or debug pins.
  Up to eight ABI 4 logical ports are independent of the physical mask.
* Firmware owns final claims in firmware/resource, plus the active
  session, deadline, watchdog and IRQ cutoff. USB transports commands
  and Tunnel bytes. The fast path never waits for a host edge.
* Physical UART and SPI mux rules and PWM slices are still RP2350
  specific. Host planning and firmware admission each check them.
  The legacy SWD receiver adapter contains STM32F103 checks. Explicit
  policies use the runtime receiver validator. Module code contains
  neither target register addresses nor physical routing policy.
* The generated MCU catalogue and pinout resolver supply target signals
  and package positions. The Cortex-emu submodule is unchanged. The
  separate closed-loop firmware adapter retains its target port model.
* Applications and experiments remain outside shared probe operations.
  The live CLI and browser run input-only workloads in observe mode.
  The SDK can operate driving Modules under an existing cooperative grant.

## Version-1 Host Planning

`probe.modules.planIO(schema, config)` validates version-1 board, target, and
fixture profiles and resolves endpoint names to board channel IDs, then to
the physical GPIO values accepted by current ABI 4 firmware. Omit `bindings`
to search deterministically for a compatible assignment, including adjacent
stream outputs and the current UART, SPI, and PWM mux/resource constraints.
An installed Module also exposes `plan(config)`. Pass the result to
`start({plan, ...})`; the transmitted package and application image are
unchanged.

```js
const boardProfile = {
  version: 1, name: "carrier", revision: 2,
  channels: {
    D2: {gpio: 9, exposed: true, reserved: false, directions: ["input"]},
    D7: {gpio: 3, exposed: true, reserved: false, directions: ["output"]}
  }
};
const targetProfile = {
  version: 1, name: "target-a", revision: 4, identity: "STM32F103C8T6",
  family: "STM32F1", package: "LQFP48",
  pads: {PA0: {directions: ["output"]}, PA1: {directions: ["input"]}}
};
const fixture = {
  version: 1, name: "carrier-a", revision: 3, board: "carrier", target: "target-a",
  connections: {
    D2: {targetPad: "PA0", fixed: true, inverted: false},
    D7: {targetPad: "PA1", fixed: true, inverted: false}
  }
};
const plan = await installed.plan({
  boardProfile, targetProfile, fixture, bindings: {sense: "D2", drive: "D7"}
});
const run = await installed.start({plan, periodUs: 1000, parameters: {}});
```

Bindings may be complete, partial or omitted. A supplied channel is
fixed. Set `preferred` to an endpoint-to-channel map and `excluded` to
channel names. Within preference groups the search favors fixed wires.
`findModuleRoutes(schema,config)` returns up to `limit` plans (default 8).
`run.findRoutes({...config,preserveExisting:true})` prefers existing
assignments. Search stops with a diagnostic at `maxSearchNodes` (default
100000). A connection marked `fixed:false` requires actual rewiring.
A plan cannot change wiring. SDK callers must confirm that work with
`confirmRewiring:true` before starting. Never rewire live outputs.

For a catalogue check supply `catalogue` as a generated MCU JSON document,
`targetSignals` as an endpoint-to-signal map and optional `configuration`
for remap fields. Set target identity to the catalogue device name. Each
specified signal must match a wired pad and its numeric package position
in a single compatible solution. The returned targetRouting describes
the required configuration. The planner does not program the target.
When supplied, voltageMv must agree on the channel, connection and target
pad. Set requireElectrical to require those declarations. Matching nominal
voltage is insufficient to establish input thresholds, contention safety
or actual wiring.

Use `available` for free dmaChannels, stateMachines, pioBlocks and timers,
and occupied for unavailable device IDs such as uart0. Use `requirements`
for maximum acceptable captureTickNs and minimumHoldNs resolution. Unknown
timing requirements fail. Estimates assume empty blocks without instruction
fragmentation. The firmware allocator remains authoritative. Search
failures include a code, reasons and candidate channels where applicable.

```sh
node host/cli/cortex-probe.js io plan MODULE.module CONFIG.json
node host/cli/cortex-probe.js io alternatives MODULE.module CONFIG.json
```

Offline planning never connects to a probe. The browser uses the same
planner. Select a package and profile, optionally fix individual channels,
and plan again after changes. For a live switch use the controls described
below.

## Qualification matrix

| Mode | Host or native evidence | A2 silicon evidence | Timing limits |
| --- | --- | --- | --- |
| Direct digital | All 240 ordered pairs, rollback and cancellation | 1200 seeded changes with io-tx7, zero overruns | 810–856 µs reported gap, 3000 µs period |
| Stream pair | 240 ordered pairs with splitPair, previously 15 ascending pairs | D2/D3 and D3/D2 at 100 kHz | Separate 500 kHz burst test below. Nonadjacent skew untested. |
| Timestamp inputs | Batch overflow, stale generation and epoch tests | D0/D1 exchanges, TIM2 comparison | 4 µs standalone or 250 ns stream sampling. Absolute accuracy uncalibrated. |
| PWM | M33 cross-slice replay and resource rejection | D2 and D3, 1 kHz at 25% | Duty retained. Phase restarts. |
| UART and SPI | Mux checks and M33 device batches | Migration untested | No timing qualification |
| Catalogue | STM32F103C8T6 TIM2 and incompatible remaps | No alternate physical target | Offline only |

Build with the connected profile, PROBE_HIL_EXPERIMENTAL=ON and
PROBE_SYSTEM_WATCHDOG=ON as in [modules.md](modules.md). Verification uses
`cmake --build build -j8`, `cmake --build build-hil -j8`,
`cmake --build build-tests -j8`, `ctest --test-dir build-tests --output-on-failure`
and `npm --prefix host test`. The current suites pass 30 native and 207
host tests. Silicon reports below are separate from these test counts.

## Remaining work

- [ ] Qualify a nonadjacent physical pair and other target packages.
- [ ] Test serial handoffs against synchronized live peers and extend
  fault injection through every phase including reset and transport loss.
- [x] Run ABI 4 images with the native Linux Cortex-emu binding.
- [x] Connect physical capture windows to virtual inputs.
- [ ] Add alternate time policies and active waveform migration where
  driver synchronization permits. Current switches freeze simulation.
- [ ] Expand firmware-owned profile identity and resource discovery.
  Current snapshots cover the active physical configuration. Host
  fixture names and voltage declarations remain external metadata.
- [ ] Extend the interface registry beyond implemented digital, PIO
  pair, timestamp, UART, SPI, PWM and Tunnel paths. No Module I2C or
  analog backend is advertised.

## Digital route transactions after b379b9c

The cooperative ABI 4 digital backend advertises feature bit 4 through
routeCapabilities(). Prepare copies the exact ordered pins and run revision
into one private slot. It validates directions, pinout, exclusivity within
the mapping and board limits. Hardware resource acquisition and receiver
validation occur at activation. Preparation reserves the transaction slot
only. The existing active grant must cover every requested output.

```js
const {token} = await run.prepareRebind({plan})
const tick = (await run.metrics()).tick + 10n
let tx = await run.commitRebind(token, {tick})
while (tx.state === "scheduled") tx = await run.rebindStatus(token)
if (tx.state !== "committed") throw Error(tx.state)
```

Omit the schedule for immediate switching between callbacks. Pass
`{atUs}` for the first available boundary at or after a probe timestamp.
A tick selects the boundary before that numbered step. End of run wins
over a pending switch. Use cancelRebind(token) before activation or
rebindStatus() to rediscover the latest token after transport loss.
Transaction commands 0x66c and 0x66d use format version 1. Legacy 0x669
is excluded while a transaction is pending. A failed activation rechecks
the previous mapping or stops passively. Freeze shifts simulation time and
finite duration by the suspension interval including teardown. Wall deadlines
remain in force. Physical transitions during the gap are unobserved.
A new baseline suppresses SDK change flags. Application-owned edge history
requires separate resynchronization if the physical level changes.

With the A2 locked receiver and io-tx1, one installed digital image switched
between D0/D2 and D1/D3 for 500 scheduled transactions at 5000 µs period.
Parameter revision 1 survived, the run completed 1544 ticks with zero
overruns and release succeeded. Reported gaps ranged from 776 to 808 µs
on the probe timer. This did not measure wire skew. The campaign exposed
CPU metrics counting accumulated frozen time, corrected by using wall
time at both ends of the callback. Native tests exercise cancellation,
a stale token, scheduling, rollback and exclusion of gaps from CPU time.

## Split output pairs after 45cbcac

The Black Pill advertises splitPair (feature bit 8). Pass the result of
routeCapabilities() into planIO as routeCapabilities for nonadjacent pairs.
Without that capability the planner conservatively retains adjacency.
The original ascending consecutive path uses six PIO words. Other orders
use a 17-word origin-zero program. SET and side-set target independent
pins in the same instruction. Two level bits select a branch, leaving
all 30 duration bits unchanged, including cancellation parking. The
previous reversed implementation swapped every pair of bits in the word,
corrupting holds. An occupied jump table can prevent admission.
Both paths use one output SM, two DMA channels and the same word format.
The input program needs 26 words, one SM and one DMA channel per input.
The split backend therefore needs another PIO block for capture.

On io-tx2 the host suite enumerated all 240 distinct ordered pairs.
A2 TIM2 observed 640 pulses at nominal 100 kHz on each of D2/D3 and D3/D2
using the same test binary with the pulse bit selected by parameter.
The spans over 639 intervals were 6367 and 6366 nominal timer µs.
Clock calibration and absolute inter-pin skew remain unqualified.
A second 500-switch digital run recorded 801–843 µs gaps, 52 µs maximum
callback work, zero overruns and verified release. The mirrored F300000
640-count regression measured 500000 and 498054 Hz centrally.
Nonadjacent physical testing requires moving the probe end of the PA3
series connection from D3 to a free channel such as D6 after disconnecting
its original signal. Update the fixture, pinout and receiver checks for
that connection and verify continuity before granting outputs.

## Idle stream migration after 8592e15

Feature bit 16 permits a stream change only after the final low pair has
completed its hold and PIO has returned to the pull instruction. Firmware
rejects outstanding reservations, queued words, unconsumed observations,
cancellation and capture loss. Replacement capture must report the same
initial levels before publication. Its baseline records are consumed
internally and elapsed capture time carries across the restart. There is
no observation during hardware teardown and reacquisition. The reported
release-to-activation interval excludes teardown. A changed initial level
can also prevent rollback, leaving the outputs passive.

The io-tx3 A2 run used a 3000 µs period. A change during an F500 block
returned conflict. After settling at −80 counts the same run switched
D2/D3 to D3/D2 and back, retaining parameter revision 1. The first
release-to-activation interval measured 867 µs. A second move finished
at −160 command and feedback with 160 pulses, no invalid transitions,
no overruns and verified release. Continuous nonzero velocity migration
remains unqualified.

Use `node host/cli/cortex-probe.js io capabilities --serial SERIAL` to
inspect a connected probe. For a trusted installed input-only Module use
`io rebind CAMPAIGN.json --serial SERIAL`. Supply settings (periodUs and
parameters), initial (a planIO configuration), and changes (an array of
objects with profile and optional tick or atUs). All routes must be fixed.
The CLI owns the run until verified stop. Browser live routing uses the
active observe session. Plan a fixed replacement, prepare, commit or
cancel, then read the current route and timing. For driving outputs use
the SDK in a cooperative session with the receiver grant established.

## Routed Cortex-emu replay after 74dff8

Pass the same planIO configuration as routing to replayModule or use
a prepared plan. A trace sample may use gpioInputs (an unsigned 32-bit
physical mask) instead of logical inputs. Output observations include
gpioOutputs, fixture and routeRevision. A sample with
`rebind: {revision: 0, routing: replacement}` changes the mapping before
that tick. Stale revisions fail. Replay models an instantaneous switch,
without a physical gap or receiver approval. Edges may identify a GPIO
instead of a logical port and supply ticks in quarter microseconds.
A stream can drain multiple 512-entry batches within a callback. Replay
rejects a per-input backlog of 1024 or more records.

## Capture and logical SDK after 7d41be3

Feature bit 32 adds standalone timestamp migration. The old queue must
be empty. Each new channel reports an initial level at timestamp zero,
then uses an accumulated active-capture offset. The A2 CLI campaign with
io-tx4 exchanged the two input channels of the edges Module every eight
ticks for ten changes at a 5000 µs period. Release-to-activation intervals
ranged from 225 to 276 µs. No overruns occurred and stop verified release.
Inputs were quiet. Events during reacquisition cannot be reconstructed.

Route-aware ABI 4 images can call module_route_events() during a step.
A successful change sets MODULE_ROUTE_CHANGED and MODULE_INPUT_GAP.
A restored route sets MODULE_ROUTE_ROLLBACK and MODULE_INPUT_GAP.
Flags accumulate until the next callback. The route_revision field is
valid with MODULE_ROUTE_EVENTS and a full-size context. The digital
example rebases its pulse level after a gap. Older binaries retain the
original field offsets and receive no extra lifecycle phase.

Use modules/include/logical.h for sampled STEP/DIR and Gray pairs. Pair
IDs name logical ports. The axis example uses the sampled decoder.
modules/include/module.h provides UART batch access, PWM duty in units
of 0.01 percent, queued SPI transmission and timestamp/stream access.
A successful enqueue does not imply a completed transaction. Receive
words arrive in a later device batch.

## Idle peripheral migration after 93b197

Capability bit 64 enables peripheral migration. A Module combining
devices and independent edge capture still needs cold restart. UART and
SPI require empty queues and an idle bus. External peers must remain
quiescent for the entire transaction. Firmware checks TX busy, available
RX and select where applicable. These samples cannot establish that an
external peer will stay silent. Received error flags and last RX timestamps
survive. Serial migration lacks physical qualification on this fixture.

PWM preserves rate, polarity and duty. The old counter must be in the
inactive part of a stable cycle with more than 20 µs until wrap, or duty
must be zero. The replacement restarts at counter zero. Phase is lost.
A busy response leaves the active run unchanged. Simulation freezes before
teardown and resumes after activation. Hardware deadline checks continue.

The io-tx6 PWM test used the A2 locked PA2 and PA3 inputs. A 1 kHz 25%
signal moved from D3 to D2 and back. TIM2 observed 53 pulses with
minimum high 249 and minimum period 996 nominal µs in the first successful
run. Ten repeat pairs passed with release-to-activation gaps of 892–939 µs.
TIM2 observed only D2. Inter-pin skew and absolute phase are unqualified.
Both mirrored 640-count bursts still reached position with measured central
rates of 500000 and 498054 Hz.

## Live environment binding after 074949

Connected HIL firmware with feature bit 128 exposes a versioned snapshot
through 0x66e. It includes the pinout bytes, package positions, debug
assignments, grant mask, session class, build CRC and receiver checks.
Successful pinout and receiver changes advance their respective revisions.
A planned start, immediate plan switch or prepared transaction uses
0x66f to compare the snapshot byte for byte before normal dispatch.
This prevents use of stale configurations, including replacement with
identical policy data during the same boot. The snapshot grants no rights.
Hardware receiver validation and lease enforcement still apply. Legacy
numeric commands retain their existing checks. Configuration changes
remain excluded while a Module owns hardware.

Supply target pad position as a positive numeric package ID for comparison
with the firmware pinout. Use fresh routeCapabilities() in planIO to
filter candidates against the current session and output grant. Names
and fixture revision labels remain host metadata. A firmware snapshot
does not authenticate a named fixture or establish physical continuity.
The io-tx7 A2 run passed ten capture changes, 30 digital changes, an idle
stream round trip and both 640-count burst roles.

## Continuity evidence with io-tx7

A 5000-change campaign used digital at 3000 µs, a 1000 ms renewal
interval and a seeded generator (0x2350, multiply by 1664525 and add
1013904223 modulo 2³²). Each choice toggled the D0/D1 input, D2/D3
output or both four ticks ahead. Parameter revision 1 survived. Release
verified after 24512 samples, zero overruns and zero dropped events.
The probe recorded 807–858 µs release-to-activation gaps and 275 µs
maximum scheduling jitter. These are observations on this bench.

The loaded motor test used one image with SHA-256
`6c1ce47a7e120541a42bb222e358ea940c7a4ed17e217b5920f4f40381317517`.
The two drive inputs were low. Applied load provided external torque.
The load changed from 50000 to 60000 at tick 15. The live run exchanged
D0/D1 and D2/D3 every eight ticks from tick 32 through 104, at expected
Gray state 00. At the first readback velocity was −77066, position −10531
and backlog −10498. Gaps ranged from 818 to 857 µs. At tick 120 current
1927, velocity −193590, position −111329 and backlog −111209 exactly
matched uninterrupted M33 replay. The large backlog was deliberate.
The test measured application continuity. No independent observer checked
individual encoder edges through the handoff. The regression and exact
parameters are in host/tests/module-emu.test.js.

## Native execution

On Linux with Node-API 8 headers, the tests build also produces
`build-tests/probe_module_native.node`. Pass the exports of that trusted
addon as `native` in place of `wasm` to createReplayModel or replayModule.
Each run owns a separate machine. Both engines use the same service traps,
instruction limit and virtual sample times. The probe_module_native CTest
runs a digital experiment and, when the WASM build is present, compares
every loaded-motor frame through ten rebindings. This measures model
agreement only. Host execution speed has no bearing on pin timing.

## Sampled signal connections

For sampled digital Modules, supply `signals` to replayModule or
createReplayModel. Each input must have one source. A synchronous
function receives tick, virtual timeUs and the previous output mask.
A recording uses `{samples:[0,1,0]}` at one sample per tick by default.
A delayed connection uses `{feedback:"output",initial:0}` to read the
previous tick. Synchronous sinks receive the output publication at the
end of each step. An external component can consume that publication and
return its next input in a source callback. Raw input masks and exchange
callbacks are mutually exclusive with named sources.

```js
await probe.safety.observe()
let recording
try {
  recording = await captureModuleInputs(probe, {
    version:1, hz:10000, count:1000, signals:[{name:"input", pin:0}]
  })
} finally {
  await probe.safety.release()
}
const observed = []
const result = await replayModule({
  image, wasm, parameters:{invert:1}, periodUs:5000,
  trace:Array.from({length:20}, () => ({})),
  signals:{sources:recording.sources, sinks:{output:e => observed.push(e)}}
})
```

A2 io-tx7 returned 1000 samples at 10 kHz on quiet D0. Native and WASM
agreed on all 20 frames. The pin had no driver or observers after release.
This is buffered hybrid replay. The first captured sample is virtual time
zero. Only integral strides are accepted and transitions between ticks
can be missed. No live host reaction latency or physical edge timing was
qualified. Use the timestamp backend for sub-tick edges.

## Servo portability regression

The five-fixture test in host/tests/module-emu.test.js compiled mirror
once at 0x20002000. The local SHA-256 was
`88dc9db8e68d065a04a7cf9fb3fe699c3019d2a63c374c4f6fad325122456b30`.
The test prints the digest for each build and checks it after each replay.
Compiler and load slot can affect that value.

The two virtual targets exercised ordered input and output tuples
(0,1,2,3), (1,0,2,3), (0,1,3,2), (0,1,6,7) and (1,0,11,4).
Six negative pulses produced −6 feedback. Each run compared the
full result history and quadrature cycles decoded from physical GPIO
masks. Only the routing and corresponding edge GPIO varied. These are
virtual pin numbers. The wired fixture still has only D2 and D3 approved
as receivers under the mirror firmware.
