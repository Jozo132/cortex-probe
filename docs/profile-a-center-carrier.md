# Profile A center-aligned carrier fixture

This is a fixture and reference milestone, not a silicon qualification. The checked-in Profile A wiring was compared with the TIM1 partial-remap routes; physical continuity and the live timer mapping have not been measured for this fixture. Keep all power stages disconnected.

| Signal | TIM1 partial remap | STM32F103C8T6 LQFP48 | Existing Profile A |
| --- | --- | --- | --- |
| U_H | CH1 | PA8, pin 29 | D8 / GP8 |
| U_L | CH1N | PA7, pin 17 | D7 / GP7 |
| V_H | CH2 | PA9, pin 30 | D9 / GP9 |
| V_L | CH2N | PB0, pin 18 | D15 / GP15 |
| W_H | CH3 | PA10, pin 31 | D10 / GP10 |
| W_L | CH3N | PB1, pin 19 | Not wired |

**Profile A2** is the reported wiring variant that moves D11/GP11 from PB6 to PB1 (package pin 19) for W_L/CH3N. It has its own [wiring policy](../host/targets/blue-pill-rp2350a-a2.json) and [carrier fixture](../targets/stm32f103c8/sram-agent/carrier-fixture-a2.json). The table, default runner modes, and recorded HIL results still refer to Profile A. Do not run the Profile A physical tests on the swapped harness.

For A2 forward capture, use the generic probe build (`PROBE_PROFILE=blackpill-connected`, `PROBE_BUILD_ID=carrier-runtime-pinout`) and build the STM32 SRAM agent with the `carrier-a2` Make target. Generate a six-channel baseline with `--profile-a2-forward` in the replay script. The runner's `--validate-a2` mode checks the mapping, exact agent and observer hashes, and six-channel mask without touching hardware. Live mode (`--authorized-bench-a2`) uploads the map and verifies readback before arming. Start with `--smoke` only after verifying continuity to PB1, isolation from PB6, common ground, and a disconnected power stage. Do not use the legacy reverse runner with this harness: its receiver admission checks PB6, not PB1. Runtime routed stimulus is tested in emulation only and still needs an A2 receiver fixture that locks the intended data pins as inputs.

The 2026-12-06 physical A2 forward campaign observed all six TIM1 lines, including GP11/PB1, across 13 vectors (24 acquisitions, excluding the separate smoke test). No acquisition overflowed; SRAM and the pinned observer were restored and all 16 probe data pins ended passive. None of the ten long center-aligned vectors at 1, 5, 10, 15, and 20 kHz or the 20 kHz edge-aligned control met frozen timing. Long captures showed about 0.33% to 0.38% relative timebase difference, not an independent clock calibration. The second 20 kHz vector stopped the main run because a GP8 rise landed at or just beyond the comparison cutoff in both raw captures; the three controls were run separately. Two short 20 kHz center-aligned controls passed edge comparison, but their nominal 125 ns and 250 ns dead times remain unqualified at 4 MS/s (250 ns spacing). Reverse operation was not exercised.

The follow-up A2 forward qualification uses 15 vectors generated and checked in Cortex-emu with the same probe and SRAM fixture images. For long captures and short 1 kHz windows, the comparison estimates one relative clock scale from the first and last GP10 rising edges, keeps GP8 trigger time zero, and compares all six lines in the scaled window. It allows up to 1% relative scale deviation and retains the original edge budget. Sampling and endpoint scale uncertainty that straddle that budget yield an inconclusive verdict. The original nominal-clock verdict remains in the report.

| Physical A2 case | Relative edge timing |
| --- | --- |
| 1 kHz center, both seeds | Pass in two-period windows at 4.024 MS/s; full modulation sweep inconclusive. |
| 5, 10, 15, 20 kHz center, both seeds | Pass in full modulation sweeps. |
| 20 kHz short center, DTG 1 and 2 | Pass at 20 MS/s. Sample-bounded gaps across all three legs and both directions: 50-200 ns for nominal 125 ns, 150-300 ns for nominal 250 ns. |
| 20 kHz edge-aligned control | Fail in both attempts; first GP8 fall about 2.4 us late. |

Use `--short` for the four short center-aligned cases independently of the edge-aligned control. The latest short run had no overrun, verified observer restoration, and left all 16 probe data pins passive. These results establish relative edge timing for the tested center-aligned cases and positive gaps for the short 20 kHz controls, not calibrated absolute frequency, pad skew, or dead-time tolerance beyond the stated sample bounds. Physical reverse operation remains untested.

## Offline fixture and reference

Build the SRAM agent and run the vector checks from the repository root:

```sh
make -f targets/stm32f103c8/sram-agent/Makefile OUT_DIR="$PWD/build/carrier-fixture" carrier
node --test host/tests/carrier-reference.test.js
PICO_SDK_PATH="$PICO_SDK_PATH" node scripts/ci.cjs native host firmware
```

The fixture uses a nominal 8 MHz TIM1 clock with PSC=0 and CKD=0, and encodes the exact interval for each DTG register value. Center mode uses PWM mode 2 and one compare preload per phase; the intended epoch is up-counting from zero, with all three compares latching at the full-period underflow boundary. The fixture checks the observed counter direction and records DWT timestamps for these updates. These timestamps are not pad measurements. The reference vectors use a common carrier, unequal initial duties and a swap, then 24 reference positions plus the closing point of one electrical cycle. Only the modulation references are separated by 120 electrical degrees. Fixed and held-out seeds are 42 and 2917185653.

## Emulator verdicts

From the repository root on Linux, set `PICO_SDK_PATH` to Pico SDK 2.2.0 with TinyUSB initialized. Supply the known A2 ROM and symbol ELF using `RP2350_ROM` and `RP2350_ROM_ELF`, or use the checked defaults under `build/rp2350-rom`. The job checks the artifact digests before building. The external ROM artifacts are not vendored or required by the default CI jobs.

```sh
node scripts/ci.cjs carrier        # compact 20 kHz bidirectional regression
node scripts/ci.cjs carrier-sweep  # five rates, seeds 42 and 2917185653, per-leg metrics
```

| Requested | STM32 TIM1 output (8 MHz) | RP2350 capture (packed, six lines) | RP2350 generation (150 MHz) | STM32 input capture (8 MHz) |
| --- | --- | --- | --- | --- |
| 1 kHz | Pass, 8000 ticks | Pass, 0.280276 MS/s; 1 us dead time unresolved | Pass, 15000 PIO ticks | Pass, six CCR channels |
| 5 kHz | Pass, 1600 ticks | Pass, 1.401358 MS/s | Pass, 3000 PIO ticks | Pass, six CCR channels |
| 10 kHz | Pass, 800 ticks | Pass, 2.802920 MS/s | Pass, 1500 PIO ticks | Pass, six CCR channels |
| 15 kHz | Pass, 534 ticks (14981.273 Hz) | Pass, 4 MS/s | Pass, 1000 PIO ticks (15000 Hz) | Pass, six CCR channels |
| 20 kHz | Pass, 400 ticks (50 us) | Pass, 4 MS/s; 125 ns and 250 ns dead time not qualified by capture | Pass, 750 PIO ticks (50 us) | Pass, six CCR channels |

Forward uses the table's six virtual routes, with PB1 on GP11. Reverse routes GP8/9/10 to PA8/9/10 (TIM1 CH1/2/3), GP7 to PA7 (TIM3 CH2), GP15 to PB0 (TIM3 CH3), and GP11 to PB6 (TIM4 CH1). This retains Profile A's receiver interlock. The replay reads ordinary CCR registers on modeled input events, not an STM32 DMA trace. Rising and falling polarities are checked in separate runs. Skew, duty and dead-time results in the reverse direction come from instrumented virtual nets, not cross-timer CCR comparisons. The per-leg forward metrics are derived from sampled pad levels; absence of sampled overlap does not exclude sub-resolution overlap.

The reverse sweep includes whole-frame swaps and a complete electrical cycle sampled at six reference positions plus its closing point. The forward sweep uses 24 plus its closing point. The compact run covers masked simultaneous transitions, counter wrap, RX overflow, a true edge-aligned control, queued cancellation and Master STOP, and a shortest admitted 7-tick output pulse. At 20 kHz the compact forward run reported up to 0.5 percentage points of duty error, 125 ns center error and 250 ns period error, with sampled dead intervals from 0.75 to 1.25 us across both directions of commutation. These are model and sampler observations, not calibrated bounds. The pulse and period checks reject extra edges and runt or mixed cycles in the vectors exercised. The host compiler schedules frames before arm; live updates one tick before/on/after a hardware latch boundary are not implemented. There is no link object to unlink in this bounded path. Physical timing, pad skew, and six-line silicon qualification remain open at every rate.

In a cooperative session with the existing locked receiver and GPIO lease, Master can prepare a finite centered sequence using `stimulus.limits()` and `stimulus.startCenter({ legs, periodTicks, frames, deadTicks, limits })`. For example, at the replay clock, `periodTicks: 750`, `deadTicks: 8`, and `frames: [[192, 352, 512], [512, 192, 352]]` declare two 20 kHz frames and swap all three widths at the next boundary. `legs` is an array of `{ high, low }` probe pin numbers. Use `stimulus.status(id)` or `stimulus.cancel(id)` and release the lease. Both outputs are active-high. Widths are integer ticks; an odd interval is centered half a tick early. The timing limits are 10 source cycles per tick (66.667 ns here), 7 ticks minimum per distinct masked event, 254 events and 8 ms total. Hardware will reject a stale clock or unrepresentable event rather than round it. This API does not change the legacy DIR/PWM, half-bridge or microsecond stimulus defaults.

Capture is bounded by its packed sample rate and buffer capacity. A slower window can observe modulation but does not replace a high-resolution dead-time window. Do not infer alignment from a fixed-duty trace without a carrier reference.

With an already authorized cooperative connection, the existing SDK can arm a passive five-line capture. Start the separately controlled target waveform only after `start()` resolves. This snippet does not drive any pins or run the SRAM agent:

```js
const mask = 0x8780; // D7, D8, D9, D10, D15
await probe.gpio.receive(mask);
try {
	const { capacityWords } = await probe.capture.limits();
	if (capacityWords * 2 < 1202) throw new Error("Insufficient capture buffer");
	await probe.capture.start({ hz: 4000000, count: 1202, mask, width: 16, mode: 1, pin: 8 });
	// Start the separately controlled waveform here.
	let status;
	do {
		status = await probe.capture.status();
		if (status.state === "running") await new Promise(resolve => setTimeout(resolve, 5));
	} while (status.state === "running");
	if (status.state !== "done") throw new Error(`Capture ${status.state}`);
	const runs = [];
	for (let offset = 0; offset < status.count;) {
		const chunk = await probe.capture.readRle(offset);
		runs.push(...chunk.runs);
		offset = chunk.nextOffset;
	}
	console.log({ nominalSampleNs: 1e9 / status.sampleHz, runs });
} finally {
	try { await probe.capture.cancel(); }
	finally { await probe.gpio.release(); }
}
```

The SRAM agent SHA-256 is `843252bd9fdf3ef63d4f1afd2195ebcbed4c8540289ae96518f3ae60ad63d747`. No new probe UF2 is proposed, no firmware was installed, and no bench run was performed. Continue with the five-line fixture before adding W_L. Any physical runner must retain the pinned observer, receiver checks, leases, and postflight verification. The previous watchdog-reset experiments observed PA10 driven low; reset-to-output-disable timing remains unmeasured. Do not treat the watchdog as an electrical interlock.