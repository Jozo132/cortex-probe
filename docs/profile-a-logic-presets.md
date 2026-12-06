# Profile A logic presets

DIR/PWM and half-bridge arrays operate at the MCU logic pins. They share the STEP/DIR route handles, cooperative Master session, GPIO admission, PIO sampler and bounded output lifetime. No command is required per edge. Probe-driven operation is experimental and requires SWD-verified locked target inputs and locked flash. Do not connect a power stage, gate driver, motor, or another output driver.

The returned `tickUs` is the nominal snapshot interval (32 us), not measured pad timing. One sample records all pins together. A same-sample handoff cannot be physically ordered; it is not evidence of zero dead time or of overlap. An overlap count records episodes with both commands sampled active; shorter overlap can be missed. An observed edge interval has nominal quantization uncertainty of one tick, before any silicon-measured contribution. The latest change mask preserves the pins observed together, not a history of all edges. Overrun makes a trace unsuitable for qualification.

## SDK

Use a cooperative `CortexProbe` connection. For drive, first prepare the locked receiver using the approved fixture or equivalent admitted target setup. Pin values below are Profile A fixture bindings. Omit `output` for capture. `read()` after `stop()` returns the bounded observation; `unlink()` releases the handle. Release on stop, rebind, expiration or fault makes the pins passive and may truncate an in-flight pulse.

```js
const pwm = probe.dirPwm;
const { handle, tickUs } = await pwm.create({
    bindings: { pwm: 0, direction: 1 }, pwmActiveHigh: true, directionActiveHigh: true,
    output: { periodTicks: 64, activeTicks: 24, direction: true }
});
try {
    await pwm.arm(handle, 100000);
    await pwm.update(handle, { periodTicks: 80, activeTicks: 30, direction: false });
    await new Promise(resolve => setTimeout(resolve, 40));
    await pwm.stop(handle);
    console.log(tickUs, await pwm.read(handle));
} finally { await pwm.unlink(handle); }
```

Frequency is `1e6 / (periodTicks * tickUs)` Hz and commanded duty is `activeTicks / periodTicks`. Nonconstant high and low intervals each require at least two ticks. The latest valid update takes effect at the next unscheduled period boundary, along with DIR, without modifying the current cycle's falling edge. Capture reports raw levels, observation duration in ticks, complete period/width when available, and the latest DIR-to-PWM and PWM-to-DIR separations. A static level does not establish a period or measured duty.

```js
const bridge = probe.halfBridge;
const { handle, tickUs } = await bridge.create({
    legs: [{ high: 0, low: 1, lowActiveHigh: false }],
    output: { periodTicks: 64, legs: [
        { phaseTicks: 0, highTicks: 24, lowToHighTicks: 4, highToLowTicks: 7 }
    ] }
});
try {
    await bridge.arm(handle, 100000);
    await new Promise(resolve => setTimeout(resolve, 40));
    await bridge.stop(handle);
    console.log(tickUs, await bridge.read(handle));
} finally { await bridge.unlink(handle); }
```

For each modulated leg, the low command deasserts at its phase, the high command asserts after `lowToHighTicks`, and the low command asserts again `highToLowTicks` after the high command deasserts. Both active intervals and both dead times require at least two ticks. `highTicks` of zero or the whole period selects a static low-side or high-side command respectively and requires zero phase and dead-time fields. Invalid pin overlap, resolution or resource requests are rejected before drive.

## Proposed Bench Run

No install or physical run was performed. With new authorization for probe `06CA3118C2203560` and target UID `1f0037000831343039303142`, first verify the logic-only wiring and the independently established 4 MiB flash size. Verify all three hashes, run the normal serial-specific installer with full backup and readback, then run the bounded SRAM campaign below. Do not use an old motion authorization.

| Artifact | SHA-256 |
| --- | --- |
| `build-profile-a/cortex_probe.uf2` (build ID `logic-f97bcb5`) | `77d106473d857b146c48237258b7f065246537e175e6670a806c40b588f794eb` |
| `build/logic-fixture/logic/agent.bin` | `b1d20e862baccc1cbac64a21d3e58cc9f02fdf119d057a40a1fcf848c73884ed` |
| `targets/stm32f103c8/pinout-observer/.wicro/build/firmware.bin` | `9f6693551c9402a870e25bb608e7eb7c26ee9b3343057d23c924d1ed8dd75375` |

Commands below are for the proposed authorized run, not offline verification:

```sh
node host/cli/install.js --serial 06CA3118C2203560 --profile blackpill-bluepill-profile-a \
  --flash-bytes 4194304 --confirm-write --firmware-image build-profile-a/cortex_probe.uf2 \
  --expected-build-id logic-f97bcb5

node host/tools/logic-presets-campaign.mjs --authorized-bench 06CA3118C2203560 \
  1f0037000831343039303142 build/logic-fixture/logic \
  b1d20e862baccc1cbac64a21d3e58cc9f02fdf119d057a40a1fcf848c73884ed \
  targets/stm32f103c8/pinout-observer/.wicro/build/firmware.bin \
  9f6693551c9402a870e25bb608e7eb7c26ee9b3343057d23c924d1ed8dd75375 \
  build/logic-qualification.json
```

The 26 trials cover both directions and seeds `42` and `2917185653`. They exercise PWM duty extremes and capture-side DIR reversal, one/three/five legs with asymmetric dead times and phase offsets, and two deliberate target-driven logic-overlap trials. Firmware update timing and queued-output stop/rebind are tested offline; the proposed physical loop does not independently qualify those operations. The SRAM runner verifies restoration and the pinned observer after each trial. Postflight checks Master and all 16 HIL pins. Progress and heartbeats go to stderr.

For probe-to-target PWM, TIM2 CH1 and indirect CH2 independently latch both PA0 edges; PA1 DIR is polled. For half-bridges, TIM2 timestamps selected edges on PA0–PA3, TIM3 on PA6–PA7, and TIM1 on PA8–PA9; the selected polarity is reversed for the held-out seed. PA4/PA5 are polling-only. GPIO snapshots also cover the timer-observed pins. Timer and GPIO records are separate, with nominal 125 ns target counter resolution, maximum observed polling gap, timer counter-read span, and overflow flags. Target playback records command-write times, not independently probed target output edges; the RP2350 samples those pins. An acceptance interval that straddles a trial limit is inconclusive.

| Capability | Offline | Silicon | Unmeasured |
| --- | --- | --- | --- |
| DIR/PWM | Capture/generation, direction reversal, boundary update, static levels, fixed and held-out vectors | Not run | Pad timing, update jitter, resolution bound |
| Half-bridge | 1/3/5 legs, both dead times, polarity, simultaneous changes, deliberate overlap, queued stop/rebind | Not run | Pad skew, sub-tick overlap, dead-time error |
| Profile A fixture | Cross-built; mailbox, evaluation and ordering regressions passed | Not run | Timer/polling agreement, physical restoration and drive behavior for this candidate |