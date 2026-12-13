# Universal IO Routing Upgrade

Status as of 2026-12-13: architecture migration in progress. This inventory
records verified current behavior and is not a claim that the requested
platform upgrade is complete.

## Repository baseline

- At investigation start, Cortex-probe was clean at review checkpoint
  `ba3f878`; there were no later commits before this implementation.
- Cortex-emu is a separate clean repository at `de5d477`. No emulator code
  has been changed for this upgrade.
- `build` is standalone (`PROBE_HIL_EXPERIMENTAL=OFF`). HIL firmware checks
  use `build-hil` (`PROBE_HIL_EXPERIMENTAL=ON`, `blackpill-connected`).
  Build success is offline evidence only. No physical target was accessed.
- The Profile B wiring reported available for this session has not been
  independently discovered or electrically validated.

## Initial implementation inventory

| Area | Verified current behavior | Architectural gap |
| --- | --- | --- |
| ABI 4 package and host SDK | `host/src/modules.js` serializes endpoint GPIOs; `host/src/io-routing.js` resolves version-1 board/target/fixture data into those bindings. `ModuleRun.rebind()` supports live digital-only GPIO changes without rebuilding the image. | Firmware does not bind approvals to host profile identities/revisions; the live route remains a numeric GPIO 0..15 map. |
| Macro runtime | `firmware/macro/runtime.c` resolves binding bytes into `probe_hil_route`; Module update, capture, stream, and device startup consume its endpoint-to-GPIO map and logical/physical masks. Physical masks now stay 32-bit through HIL sampling and publication. Active digital-only rebinding uses a per-run generation, input baseline, and candidate rollback. | The route and lease still admit only GPIO 0..15. Stream, edge-capture, and device drivers have no migration hooks; route/profile approvals are not firmware-owned. |
| HIL and GPIO lease | `firmware/hil/rp2350.c` and Module runtime carry 32-bit sample/output masks. `firmware/board/gpio_lease.c` accepts a 32-bit mask but currently rejects anything outside `0xffff` and creates one resource claim per bit. | The current profile exposes only GPIO 0..15; the lease has no board-profile capability input or general physical-pin ownership map. |
| PIO stream | `firmware/hil/stream.c` admits two streamed outputs and up to four timestamp inputs. PIO/DMA drive two adjacent pins, with a six-cycle output loop. The former ascending-only restriction now accepts either order for adjacent outputs by swapping the two bits in each packed sample on the reversed path. | Nonadjacent groups, multiple output groups, general capability selection, PIO/DMA alternatives, and independent timing qualification are absent. |
| Peripheral devices | `firmware/hil/devices.c` maps UART, SPI, and PWM using RP2350 GPIO arithmetic and SDK mux rules, then claims fixed peripheral instances. `host/src/module-devices.js` provides corresponding host admission rules, and automatic planning searches assignments accepted by those rules. | No shared peripheral capability registry/resource planner; firmware does not consume board/fixture profiles; host and firmware retain separate algorithms. |
| Runtime target pinout and receiver policy | `firmware/protocol/dispatch.c` validates the fixed set of 16 probe channels for Module start and active digital rebind, while HIL acquisition rechecks receiver policy. | Configuration is not bound transactionally to board, target, fixture, policy revisions, and Module requirements. |
| Board/profile model | `boards/cortex_probe_blackpill.h` selects a compile-time RP2350A board and onboard controls. | No runtime board-profile schema for exposed/reserved GPIO, electrical restrictions, or available resources. |
| Target pinout | `host/src/pinout.js` uses the generated MCU catalogue and pinout resolver. Existing fixture matrices and tests include Profile A/Profile A2 data. | Target resolution is not integrated into Module route planning; actual fixture connections and desired peripheral functions are not separate validated models. |
| Virtual execution | `host/src/module-emu.js` executes ABI 4 images; `createReplayModel()` implements the `liveExperiment()` start, stimulus, observation, and stop lifecycle and supplies per-frame assertions. Execution metadata distinguishes logical endpoints and emulated timing from routed GPIO and hardware timing. | Replay and physical execution still do not share one binding/backend plan; emulated timing is not physical timing. |
| Browser and CLI | `cortex-probe io plan`, the browser, and the host SDK use the shared planner for explicit and constrained automatic bindings, including current adjacent-stream and peripheral mux/resource rules. The browser supports offline route inspection and channel selection. | No firmware-owned profile approval or electrical validation; browser planning does not control a live rebind. |
| Tests and evidence | Host tests cover cross-fixture image-hash portability, all 240 ordered distinct direct GPIO pairs in the current envelope, and replay/physical lifecycle assertion parity. Native HIL coverage verifies digital state continuity, input rebasing, candidate rollback, and dispatch pinout gating. | No peripheral/stream rebind fault campaign or current Profile B qualification. |
| Qualification workloads | Motion, CNC, and GPIO analyzer tools contain additional D0..D15 and 16-bit assumptions. | Keep these as external qualification clients; migrate their interfaces only after generic logical routing is available. |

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

Version 1 covers explicit and automatically assigned routes, one
channel-to-pad fixture connection per board channel, and direction
compatibility. Automatic assignment backtracks over unique board channels and
target pads, rejects nonadjacent stream outputs, and applies the current
UART/SPI/PWM resource checks. It reports a constraint-specific error when no
compatible assignment exists. Automatic-planning errors expose `code`,
`reasons`, and per-endpoint `alternatives` containing individually viable
channel/GPIO/pad choices; those choices may not be jointly compatible. A
successful plan contains the selected, fully validated assignment.
`probe.modules.routeCapabilities()` returns
the current firmware GPIO mask, logical-port limit, digital/rebind features,
and a qualification level. Pass that object as `routeCapabilities` to
constrain planning to the reported firmware envelope; firmware still
revalidates every live route. The current record reports unit-test coverage
only, not silicon qualification. The planner rejects reserved/unexposed
channels, duplicate ownership, disconnected channels, inversion, and GPIOs
not present in the advertised 32-bit firmware capability mask. Without an
explicit capability record, it uses the current firmware default mask
`0xffff`; the RP2350 firmware in this repository still acquires only GPIO
0..15. The result marks
`firmwareValidationRequired` and `electricalValidation` as not described:
profile inputs are planning data, not firmware approvals. Receiver/resource
profile inputs are planning data, not firmware approvals. Plan-based SDK start
profile inputs are planning data, not firmware approvals. Plan-based SDK start
and digital rebind query the connected firmware's route capabilities and
reject unsupported GPIO masks or logical-port counts before sending commands;
rebind additionally requires the advertised warm-rebind feature. Firmware
still validates every accepted route. General alternate-function and
electrical constraints, multiple connectors, firmware-owned profile revision
binding, and a shared host/firmware capability registry are not implemented.
`requiresRewiring` is true when any selected fixture connection is marked
`fixed: false`; it reflects profile metadata only, not a live wiring check.
SDK start and live rebind reject such a plan unless the caller sets
`confirmRewiring: true` after making the fixture change. The browser requires
the matching operator checkbox before Start. This acknowledgment does not
verify wiring or authorize electrical operation.
Offline CLI and browser planning are described below.
Validation: `node --test host/tests/modules.test.js` passes 10 tests;
`npm --prefix host test` passes 191 tests.

## Offline CLI Planning

Run the same host-only planner against a built Module package and a JSON
configuration file:

```sh
node host/cli/cortex-probe.js io plan MODULE.module CONFIG.json
```

The command does not connect to a probe. Its JSON result is marked
`host-plan-only`; a successful plan still requires firmware validation when
the Module is started. Invalid or unavailable profile routes are rejected by
the shared planner. This command does not add firmware approval, electrical
validation, or runtime rebinding. Automatic-planning failures are emitted as
JSON on stderr with `code`, `reasons`, and endpoint `alternatives`.
Validation: `node --test host/tests/io-routing-cli.test.js` passes 1 test;
`npm --prefix host test` passes 191 tests.

## Offline Browser Planning

The browser accepts a local ABI 4 `.module` package and a version-1 route
configuration with `boardProfile`, `targetProfile`, and `fixture` objects.
It builds one channel selector per logical endpoint, using any `bindings` in
the configuration as initial selections. Leaving all selectors empty requests
automatic assignment; a partial selection must be completed or cleared.
Planning calls the same
`planModuleIO` function as the SDK and CLI. A successful result is labeled
`host-plan-only`; a matching plan is passed to Module start, where firmware
continues to validate the GPIO bindings and resources.

The A2-style D11/GP11-to-PB1 regression is an offline planner test only. The
existing Profile A2 wiring descriptor is not itself a version-1 route
configuration, and this test establishes neither continuity nor electrical
or silicon agreement. Browser planning does not add firmware approval or
physical qualification.
Validation: `npm --prefix host test` passes 191 tests.

## Constrained Automatic Assignment Checkpoint

Automatic planning now searches for valid routes instead of requiring
explicit bindings for every stream or peripheral Module. Each candidate is
checked against the existing stream adjacency and peripheral mux/resource
rules; search backtracks when a candidate fails and returns a deterministic
reason when no compatible route exists. This does not add nonadjacent or
multiple stream groups, new peripheral pin capabilities, firmware-owned
profile approval, or physical qualification.

Validation: `node --test host/tests/modules.test.js` passes 10 tests;
`npm --prefix host test` passes 191 tests. The HIL firmware and its peripheral
rules are unchanged by this host-planner checkpoint.

## Capability-Driven GPIO Addressing

The shared planner and ABI 4 host serializer now accept physical GPIO IDs
0..31 only when the supplied route-capability mask advertises the bit. The
default capability mask remains `0xffff`, matching the current RP2350 board
profile and preserving its 0..15 envelope. Start and digital rebind packets
carry the wider ID in their existing byte field; the current firmware still
rejects GPIOs outside its board mask. This is host-side addressability, not
qualification or firmware support for additional pins.

Plan-based SDK start and live digital rebind query the connected firmware's
Plan-based SDK start and live digital rebind query the connected firmware's
route-capability record and reject GPIOs or logical-port counts that it does
not advertise before issuing the operation; rebind also requires its warm-
rebind capability. Firmware still performs its own route, receiver, and
resource validation. This preflight does not bind host
board, target, fixture, electrical, or policy revisions to firmware.

Validation: `node --test host/tests/modules.test.js` passes 10 tests and
Validation: `node --test host/tests/modules.test.js` passes 10 tests and
`npm --prefix host test` passes 196 tests. Coverage includes automatic
selection and ABI 4 serialization of GPIO 31 under an explicit 32-bit
capability mask, plus rejection before start/rebind when connected firmware
advertises only `0xffff`, plus fixture-independent images and shared replay
lifecycle assertions. No firmware or physical behavior changed.

## Verified checkpoint
- `d77637e` introduces the shared HIL Module route object and routes update,
  capture, streaming, and device startup through it.

- [x] Resolve one `probe_hil_route` before activation and pass it to Module
  sampling/output, timestamp capture, streamed IO, and device startup. The
  wire format and current GPIO 0..15 limit remain unchanged.
- [x] Native HIL Module integration verifies permuted inputs/outputs and
  rejects logical GPIO helper calls with the wrong endpoint direction.
- `9a48fc9` admits reversed adjacent streamed GPIO pairs and adds the
  exhaustive 240-pair host planner regression.
- `fed330a` adds size-tagged logical digital GPIO helpers and migrates the
  digital example and Cortex-emu replay context.
- [x] Record the initial source inventory and migration checklist.
- [x] Admit both orders of an adjacent two-GPIO streamed output pair in
  host planning and firmware setup while retaining the existing PIO/DMA
  program and ascending fast path.
- [x] Exhaustive host planning test: 30 admitted of 240 ordered distinct
  GPIO pairs.
- [x] Add size-tagged logical GPIO read/write helpers and use them in the
  digital example; the same image passes `node --test
  host/tests/module-emu.test.js` (14 tests).
- [x] `npm --prefix host test`: 185 passed, 0 failed.
- [x] `cmake --build build-hil -j4`: HIL-enabled RP2350 firmware linked.
- [x] `cmake --build build-tests -j4 && ctest --test-dir build-tests
  --output-on-failure`: 29 passed, 0 failed.
- [ ] Measure reversed-path submit overhead and requalify physical output
  skew, maximum rate, and existing burst-load motion behavior.
- [ ] Do not claim arbitrary nonadjacent routing from the adjacent-pair
  change. Current admission covers 30 of the 240 ordered pairs of distinct
  GPIOs in the D0..D15 range, versus 15 before this change.

## Implementation checklist

1. **Identifier and route model**
   - [ ] Define distinct endpoint, logical channel, probe GPIO, target pad,
     peripheral signal, resource, and route identifiers.
   - [x] Resolve a route before activation and use it for Module sampling,
     output translation, capture, stream, and device route selection.
   - [ ] Carry route identity and generation through lease release, cutoff,
     recovery, board capabilities, and target/fixture policy validation.
   - [ ] Preserve ABI 4 and legacy package decoding; add size-tagged service
     extensions and feature negotiation before adding new Module services.
   - [x] Add version-1 host validation for board, target, and fixture
     profiles and explicit logical endpoint bindings.
   - [ ] Add firmware-owned profile revisions, approval association,
     migration handling, and versioned binding transactions.
2. **Capabilities and planning**
   - [x] Add a versioned direct-digital route record with GPIO mask, logical
     port capacity, and unit-test qualification. It does not claim silicon
     qualification or peripheral capabilities.
   - [x] Add host dry-run planning for explicit routes and constrained
     automatic digital, adjacent-stream, and UART/SPI/PWM assignments, using
     optional firmware GPIO limits. Firmware validates live routes.
   - [x] Honor advertised physical GPIO capability bits through GPIO 31 in
     host planning and ABI 4 start/rebind serialization; retain `0xffff` as
     the current RP2350 default and require firmware validation.
   - [x] Preflight plan-based SDK start/rebind against firmware-advertised
    GPIO bits and logical-port capacity before sending route commands, and
    require the warm-rebind feature before live rebinding.
   - [ ] Plan complete peripheral, PIO, DMA, timing, receiver, fixture,
     electrical, and resource constraints with firmware-side final-plan
     validation.
   - [ ] Return machine-readable alternatives and rejection reasons.
3. **Hardware routes**
   - [ ] Separate physical GPIO masks from compact logical endpoint masks
     and remove the 16-pin assumption where the hardware/profile supports
     more channels.
   - [ ] Qualify arbitrary logical permutations, nonadjacent output groups,
     independent synchronized streams, and timestamp capture. Reject any
     backend that cannot meet requested timing or atomicity.
   - [ ] Measure translation overhead, rate, skew, jitter, resource use,
     and preserve existing fast paths.
4. **Transactional rebinding**
   - [x] Add an active digital-only rebind with per-run generation checks,
     receiver/lease validation, and rollback when a candidate route fails.
   - [x] Reconcile host route state from firmware status after a dropped or
     malformed rebind response.
   - [ ] Complete firmware-owned profile approval and the prepare/commit
     protocol; the current GPIO route is still numeric and limited to 0..15.
   - [x] Preserve Module memory, parameters, results, output latches, queues,
     and tick state across digital rebinds; baseline inputs without synthetic
     changes.
   - [ ] Migrate stream, edge-capture, and peripheral state across routes.
   - [ ] Specify freeze/continue/resynchronize time policies and report
     acquisition gaps and driver-specific state migration.
   - [ ] Test cancellation, faults, STOP, watchdog, resource conflicts,
     generation rollover, and repeated rebinds.
5. **SDK and execution backends**
   - [x] Add typed logical digital GPIO read/write helpers with size and
     feature checks; virtual replay exercises the same Module binary.
   - [x] Share assertion evaluation between replay and physical experiment
     results, preserving uncertainty requirements for physical timing metrics.
   - [ ] Add STEP/DIR, encoder, PWM, serial, SPI, and stream services with
     optional lifecycle notifications.
   - [ ] Unify physical, native, Cortex-emu, recorded, synthetic, and hybrid
     execution behind explicit direction, ownership, and timing contracts.
   - [ ] Integrate pinout resolution with fixture connections and distinguish
     immediately usable routes from routes requiring rewiring.
6. **Interfaces and qualification**
   - [x] Expose the same host planner through SDK and offline CLI; do not
     create a CLI-specific routing algorithm.
   - [x] Add offline browser route inspection and channel selection using the
     same planner; do not create a browser-only routing algorithm.
   - [ ] Add capability matrices, rebind fault campaigns, and generic
     non-motion workloads.
   - [x] Cover all 240 ordered distinct direct-digital GPIO pairs in the
     current D0-D15 firmware envelope, including ABI binding order.
   - [x] Verify that changing fixture GPIO assignments changes only the ABI 4
     start bindings, not the compiled Module image hash.
   - [ ] Qualify physical configurations only after discovering and
     validating the live board, fixture, receiver state, and wiring.
   - [ ] Publish measured performance, compatibility matrices, migration
     guidance, and known limitations.

## Evidence and limits

The host and native tests validate adjacent-pair planning, all 240 ordered
distinct direct-digital pairs in the current D0-D15 envelope, one permuted
Module route through logical input/output translation, a digital-only
warm rebind with candidate rollback and route-status recovery after failed
replies, binary-hash portability across two fixture routes, and shared
assertion evaluation for replay and physical experiment observations. The
browser test validates shared-planner handling of the
reported A2 D11-to-PB1 mapping and a reserved-channel rejection using
synthetic version-1 profile objects. The HIL-enabled firmware build compiles
the shared route consumers. These checks do not establish physical output
timing, arbitrary pin routing, physical rebind continuity, or Profile A2
electrical behavior. A bounded Profile A2 forward-capture repeat was run on
2026-12-13; see the [carrier report](profile-a-center-carrier.md). It does not
qualify the reusable backend architecture or the remaining acceptance
scenarios.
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
finite duration by the measured release-to-activation gap. Wall deadlines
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
