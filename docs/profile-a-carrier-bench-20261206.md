# Profile A differential carrier bench, 2026-12-06

Partial qualification. The forward campaign observed five connected STM32 outputs using the existing harness: U_H/PA8/GP8, U_L/PA7/GP7, V_H/PA9/GP9, V_L/PB0/GP15, W_H/PA10/GP10. W_L/PB1 was neither enabled nor observed. No rewiring, flash writes to the STM32, or RP2350-to-STM32 output trials occurred.

## Frozen inputs

- Probe `06CA3118C2203560`, target `1f0037000831343039303142`; build `carrier-7d16513-profile-a` from Cortex-probe `7d165133a4c8a2ba87a53f1e0bda59b1daf4eef8`, Pico SDK 2.2.0. UF2 SHA-256 `56820b088b79aab97d9e0041ac3c72ef5c8751fd39d048bcfd92bd9367cea8e4`; replay ELF SHA-256 `9c4f8c7c62af7fb7a7163e19fccc7dc9e45bb30f576075c0d30ad1d2e11f28d0`. Installer verification and full backup are under `build/validation/b850559dee53334c36860349`.
- The physical SRAM variant and pinned observer SHA-256 are `843252bd9fdf3ef63d4f1afd2195ebcbed4c8540289ae96518f3ae60ad63d747` and `9f6693551c9402a870e25bb608e7eb7c26ee9b3343057d23c924d1ed8dd75375`. Exact fixture bytes, request frames and image pair were shared by replay and silicon. Seeds were `42` and `2917185653`; the long trials included unequal duty, preloaded swaps and the complete 120-degree reference cycle, including its closure in the emitted program.
- Replay started on `b59619733fc64af2861c46c1ec54c0844cafd59b`. A reproducible 1 kHz W_H discrepancy exposed the raw-CCR route when CH3N is disabled. The final baseline used the runtime change committed as `7ddb75e10f7edfe0afc35615ce7a2279924dddcc`; its native test was added after acquisition. The frozen 13-case log SHA-256 is `9b56892159aa43e49762537a995c034b392a08c55164668b510a5940013f4d5a`. No physical PWM was started before freezing this log.

Run `tests/replay_rp2350_pad_timing.cjs` through Node with the installed ELF, A2 ROM, A2 symbol ELF, five-line `carrier` build directory and `--profile-a-forward`. Redirect its stdout to a baseline log. Run `host/tools/carrier-forward-bench.mjs --validate` with the baseline log, fixture directory, observer binary and a new report path. With explicit bench authorization, substitute `--authorized-bench`; `--rate=HZ` selects one rate and `--controls` selects the short 20 kHz controls. Raw per-line/per-frame comparisons and installation artifacts remain under ignored `build/`.

## Physical results

The table gives the first seed-42 long trial at each rate. Period removes the intentional frame-to-frame rise-phase changes. Max duty error is in percentage points, and center displacement is relative to the frozen trigger, so it includes accumulated clock disagreement. Both dead-time columns cover U/V only. The frozen comparison tolerance was two samples plus six nominal 8 MHz ticks; it was not increased after observing the mismatches. Sampling rates are divider-derived, not externally calibrated.

| Nominal / configured Hz | MS/s | Period (us) | Max duty error | Max center (us) | L-to-H / H-to-L (us) | Forward timing verdict |
| --- | ---: | --- | ---: | ---: | --- | --- |
| 1000 / 1000 | 0.280276 | 1000.291-1006.617 | 0.613 | 101.544 | Inconclusive: 3.568 us samples vs 1 us programmed | Both seeds mismatched on repeat |
| 5000 / 5000 | 1.401358 | 200.082-201.384 | 0.566 | 20.789 | 0.714-1.427 / 0.714-1.427 | Both seeds mismatched on repeat |
| 10000 / 10000 | 2.802920 | 100.042-100.719 | 0.576 | 10.089 | 0.714-1.070 / 0.714-1.070 | Both seeds mismatched; held-out final U_H edge absent once |
| 15000 / 14981.273 | 4 | 66.875-67.250 | 0.375 | 7.250 | 1.000 / 1.000 | Both seeds mismatched; held-out final U_H edge absent twice |
| 20000 / 20000 | 4 | 50.000-50.375 | 0.500 | 4.625 | 1.000 / 1.000 | Both long seeds mismatched; held-out final U_H edge absent once |

All 26 acquisitions completed without a capture overrun, and every run reported successful fixture execution and verified target restoration. Edge counts otherwise matched within the scored window. A predicted final U_H edge falling outside the physical capture window is not evidence that TIM1 omitted that pulse. The accumulated displacement is consistent with clock disagreement, but no independent calibration isolated that from firmware or model effects. No inter-leg skew is claimed.

The first sweep divergence was 1 kHz, seed 42, frame 2 (zero-based), U_H falling: expected 19872 ticks, observed 19951.79, tolerance 63.0867. The repeat first exceeded tolerance at frame 3, U_H rising: 22360 vs 22435.06 ticks. At 20 kHz, seed 42, frame 8, U_H rising was 3095 vs 3106 ticks with tolerance 10 (386.875 vs 388.250 us, tolerance 1.250 us); the same discrepancy repeated. This is a 1.375 us difference, not the measured carrier error.

At 20 kHz the five-line short center trials with DTG=1 and DTG=2 passed edge count, polarity and the frozen timestamp comparison. Their 125 ns and 250 ns dead times are inconclusive at 250 ns sample spacing. The edge-aligned control captured all expected edges but mismatched twice: seed 42, frame 0, U_H falling, 104 vs 124 and 126 ticks, tolerance 10. No long 20 kHz vector passed differential timing.

## Outstanding and recovery

Reverse physical testing is not qualified at any rate. The reverse emulator reads modeled CCRs directly; it does not execute a matching physical reverse recorder. Its GP8/GP7/GP9/GP15/GP10/GP11 routing is not evidence of six independently observable physical channels. Freeze a replay using the actual receiver fixture, supported channels, expected timebase and overflow behavior before arming RP2350 output. Static 0%/100%, minimum-pulse cases and live latch-boundary updates were not exercised on silicon; preloaded swaps are not live updates.

Preflight verified the target UID, exact 6956-byte observer, locked flash and fresh mailbox response. Each trial restored scratch SRAM, reset to the pinned observer, verified exact flash bytes and a fresh mailbox acknowledgement, then checked flash lock. Each group ended with the installed Master INFO and 16 passive HIL pins. Drive remains experimental; the candidate disables the experimental watchdog, and reset-to-output-disable timing has not been measured.

Raw report SHA-256 values, stored locally under `build/center-carrier-physical-candidate`:

| Report | SHA-256 |
| --- | --- |
| `forward-smoke.jsonl` | `783d5c2dbb7fda854eb8f0c1d35a55bea778e3939aab655c1b403842759492bb` |
| `forward-sweep.jsonl` | `5e77e09b4ae6a8f3231cc84e8e1836b5498cea664b1816b5d4d852ecd497c151` |
| `forward-15000.jsonl` | `8ca90512b5776df0d5964b67132a237cd105c4cb571a4ce511024c318f52e524` |
| `forward-20000.jsonl` | `7f972c425d140ec261c8fc8874d601d8162a6d1d1a30d9142ceb09627e6e5ed3` |
| `forward-controls.jsonl` | `71bfc50e726ffcc971cb8ac11ccbd4106c6142c2a635d72bccc0ff51a0631b1f` |