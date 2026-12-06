# Digital session presets

The first milestone is an RP2350-local STEP/DIR to quadrature loop. The host
binds named signals to fixture data pins, supplies timing parameters, starts
one bounded session, and reads its results. STEP/DIR and A/B use the same
clock. The session must keep running while the host is idle. No preset may
depend on the timed macro's single outstanding pulse slot.

## Offline motion engine

The [motion engine](../firmware/scheduler/motion_session.h) is independent of
board wiring and the clock frequency. It accepts one complete input snapshot
per tick in strictly increasing order. It reports rising STEP edges, signed
steps with unambiguous direction, setup and hold violations, and the last STEP
width and period. An ambiguous setup edge is counted but produces no encoder
feedback. Hold violations are reported separately, not retroactively removed
from the signed count. Initial levels establish the direction without claiming
a measured pre-session setup interval.

Each accepted step schedules a full Gray-code cycle. The bounded queue merges
compatible same-tick pin updates into a single mask/value record and rejects
conflicting updates. Backlogged cycles preserve spacing and can increase
scheduled response latency. Queue exhaustion or an unrepresentable tick stops
the engine and clears the queue. The separate quadrature decoder reports
position in transitions, direction, last transition period, and invalid
changes. The native test checks a seeded sequence and both directions using
that independent decoder. These are logical ticks, not measured GPIO latency.

## Hardware acceptance

The connected Profile A build exposes `probe.motion.create`, `arm`, `read`,
`stop`, `rebind`, and `unlink` via Master. The named `step` and `direction`
input ports and `a` and `b` output ports are bound by fixture data; the
built-in signed-step connection is fixed and needs no macro. Macro port
grants are not implemented; the existing macro ABI is unchanged.

Two routes can share input pins but cannot drive the same pin. Passive
analyzer capture can observe either route. Arming checks the locked output
receivers and claims the route queue and a shared PIO and timer service. A
single sampler captures a 16-pin vector every nominal 32 us for all routes.
Rebinding one route leaves the sampler running for the other. A shared timer interrupt drains
samples and performs atomic masked SIO writes, without a USB dependency or
a per-edge routing lookup. No DMA or dedicated output PIO is used. A capture
backlog or transition queue overflow cuts that route. The sample interval
is not an output latency or jitter bound; pulses shorter than the sample
interval can be missed without an overflow indication.

`initialAB` encodes A in bit 0 and B in bit 1. `stop` clears queued output
and leaves the handle linked. `unlink` drops the handle after releasing the
pins. `rebind` rejects route conflicts before releasing the old route and
returns a new, disarmed handle; it does not reserve hardware for a future
arm. There are no physically verified drive or release claims for this
preset. Profile A drive remains experimental.

The [SDK example](../host/tools/motion-preset-example.mjs) accepts a fixture
module with two `bindings` records and `prepare(probe)`, `select(bindings)`,
`burst(signedSteps, tickUs)`, `position()`, and `release()` methods. The
fixture must establish cooperative SWD and lock eligible A/B receivers in
`prepare`. `burst` must wait for the expected A/B output to settle, and
`position` must return an independent quadrature transition count. Invoke
the example only during an authorized bench run. This repository does not
yet supply a motion SRAM fixture module.

Remaining physical acceptance:

1. Admit all GPIO, clock, PIO/DMA and cutoff resources before start. Check the
   actual output receiver pins using the existing board restrictions and the
   locked digital-input check. Keep drive experimental. Verify passive cleanup
   on stop, disconnect, lease expiry, overrun, timeout and fault.
2. Capture a synchronized input vector and consume output records with one
   atomic write per tick. Measure start alignment and latency with an
   independent capture. Treat lost samples, missed deadlines and output
   underruns as errors, not partial successes. Report timestamp resolution and
   uncertainty separately from the configured response offset.
3. Use a seeded STM32 SRAM fixture to emit steps and reversals and count A/B
   independently. Configure it once, then run without host intervention.
   Compare commanded edges, signed steps, returned position, invalid
   transitions, overruns, and measured latency. Treat a result whose uncertainty
   crosses an acceptance threshold as inconclusive.

## Preset boundaries

| Preset | MCU-facing signals and behavior |
| --- | --- |
| DIR/PUL and DIR/PWM | DIR, STEP or PWM, optional EN. Generate pulses and duty changes; capture signed counts, width, frequency, duty, and direction setup/hold. |
| Quadrature | A/B and optional Z. Generate forward/reverse motion and index; decode position, direction, period, and invalid transitions. |
| Absolute and commutation | Configurable digital pin group. Emit simultaneous bit patterns and declared overlap states; report ambiguous inverse mappings. |
| Half-bridge array | One to five HIN/LIN pairs, optional EN/FAULT. Capture duty, dead time, overlap, and phase; generate logic-level test vectors or simulated fault feedback. No power-stage qualification. |
| UART and RS-485 control | TX/RX, optional DE and /RE. Observe TX, drive RX, measure enable and turnaround, and support a local bidirectional peer with framing and response delays. |
| Modbus RTU | Reuse UART and direction control. Support client/server roles, addressing, CRC, silence intervals, response timeouts, and exceptions. |
| Classical CAN | CAN_TX and CAN_RX. Resolve the controller's own bits, peer ACK, and arbitration with a dedicated bit-timing backend. Qualify each claimed bit rate and sample-point budget. No CANH/CANL qualification. |

Keep the [Profile A route matrix](../host/targets/profile-a-gpio-af-matrix.json)
physical CAN1 bus result blocked. A distinct controller-pin test would monitor
CAN_TX on D14/PB9 and return resolved CAN_RX on D13/PB8. It must measure latency
against the configured sample point before claiming any bit rate. This needs no
change to the existing physical-bus qualification.

Keep presets and fixture bindings as runtime data. An SRAM macro may compose
admitted sessions once that interface exists; neither a new binding nor a new
set of preset parameters should require rebuilding emulator WASM.