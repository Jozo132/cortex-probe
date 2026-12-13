# Experimental real-time HIL

HIL is experimental, disabled by default, and not qualified for connected equipment. The `hil` capability remains `false`, including in experimental builds. Do not rely on this implementation for electrical safety or production control.

The macro runtime can run a simulation module on the probe, sampling digital inputs and publishing digital outputs without a USB round trip per update. It uses runtime pin mappings, mixed GPIO ownership, and receiver-policy checks. A cooperative SWD session and valid runtime pinout and receiver policy are required; a disconnected target cannot satisfy the production receiver check. This experimental macro mode is built only with `PROBE_HIL_EXPERIMENTAL=ON` and the `blackpill-connected` profile.

## Module and SDK

An ABI 3 module uses a manifest with `capture: "hil"` and at least one input and one output. Endpoint names and bound D0-D15 pins must be distinct. For example, the manifest fields include:

```json
{
	"name": "feedback",
	"version": 1,
	"capture": "hil",
	"maxSamples": 4096,
	"endpoints": [
		{ "name": "sense", "direction": "input" },
		{ "name": "drive", "direction": "output" }
	],
	"parameters": [],
	"results": []
}
```

Use the existing ABI 3 ELF build and `host/tools/pack-macro-v3.mjs` packaging workflow. The entry point receives `MACRO_BEGIN` once followed by `MACRO_HIL_UPDATE` events. `level` reads a bound endpoint; `output` sets a bound output endpoint. Endpoint service indices are one-based in manifest order. Output levels persist until changed, and `pulse` is unavailable. Results use the existing `macros.resultsV3()` API.

After loading the module and establishing the cooperative session, mappings, and receiver policy, the host API is:

```js
const id = await probe.macros.startV3({
		bindings: { sense: 0, drive: 1 },
		parameters: {},
		periodUs: 2000,
		durationUs: 100000
});
try {
		const status = await probe.macros.poll(id);
		console.log(status);
} finally {
		await probe.macros.stop(id);
}
```

The requested duration must fit within the current session deadline; the SDK accepts at most 30 seconds. Poll reports the existing macro state and sample count plus `error`, `releaseFailed`, `overruns`, requested `periodUs`, `maxLatencyUs`, input and output masks, and absolute `deadlineUs`. The latency and deadline are `BigInt` microseconds on the probe clock. HIL uses the existing macro states, including `running`, `stopped`, `failed`, `timeout`, and `missed`; errors identify acquisition, cutoff, revocation, sampling, module, output mask, drive, clock, overrun, or timeout failures. A failed release remains owned and is retried; stop reports failure while release is pending.

## Safety and timing limits

Updates run in the main loop, and receiver policy is checked over SWD before acquisition and each output publication. SWD and other work add variable delay. A missed update or deadline terminates the run. `maxLatencyUs` is a software observation from scheduled tick to completed publication, not a physical input-to-output measurement. No update rate, physical latency, jitter, uncertainty, or maximum release time is qualified.

The RP2350 backend revokes outputs through a hardware-alarm interrupt and uses a 20 ms watchdog as a fallback when execution or interrupts stall. Watchdog reset and software cleanup are not independently measured fail-passive mechanisms. ABI 3 modules execute as privileged native code and can potentially alter watchdog, interrupt, GPIO, or alarm hardware. Therefore arbitrary module faults or hostile modules are not contained, and release on every fault is not guaranteed. A protected execution boundary and independent fault/release qualification are required before advertising HIL.

## Current evidence

Native tests exercise macro scheduling, module bindings, resource ownership, policy changes, release retries, and protocol handling. An integration test runs the macro lifecycle through the RP2350 backend with mocked hardware. Mock results do not establish physical timing or electrical safety.

On an unwired RP2350, the SRAM-only `tests/hardware/hil_loopback.c` fixture passed controller and driver role checks, alarm cutoff, simulated policy rejection, and passive cleanup at a nominal 2 ms period. Forced GPIO inputs and output pad readback were used; this was not cross-pin electrical loopback. The refactored backend fixture reported maximum software durations of 10 us and 9 us in one run, using a stubbed receiver check and a busy-wait test loop. It did not execute a macro. These observations are not a supported rate or a physical latency bound.

In a separate fault-injection run of the earlier prototype, the fixture reported its watchdog armed with outputs enabled, then stopped with interrupts disabled. The probe returned to its original firmware and both output pins were observed passive afterward. The restored firmware did not report a reset reason, and no independent release-time measurement was available. Physical receiver-policy enforcement, connected-target operation, independent capture/output timing, and bounded release under faults remain unqualified.