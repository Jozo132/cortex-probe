# Profile A carrier timing follow-up, 2026-12-06

Started from Cortex-probe `3916c2f` and Cortex-emu `7ddb75e`. The installed probe image, STM32 carrier image, observer, wiring and frozen forward baseline are unchanged from the [original campaign](profile-a-carrier-bench-20261206.md). A separate CCR side-effect fix updates the pin to `00ac95dfc6ce21e7fff0a7b7ee482abfcd474685` for the receiver check; it was not used to change the archived forward predictions.

## Long-vector timing

At 20 kHz, seed 42, the center fixture uses ARR=200, PSC=0, and PWM2. The frame-7 top update lets the firmware write frame 8's CCR1 preload of 39. It transfers at the following zero boundary, nominal timer tick 3200, and U_H rises at tick 3239 plus DTG=8. The expected trigger is frame-0 CCR1=144 plus DTG=8, so the frozen edge is `3200 + 39 + 8 - 152 = 3095` timer ticks. A fresh run recorded DWT observations for boundaries 6/7/8 at 2838/3241/3626 cycles from the fixture epoch. Those are software reads after UIF, not the instant of compare transfer. The archived report did not save these words. The acquisition triggers on U_H rising; the sample origin follows GPIO detection and the PIO wait instruction, rather than recording the analog threshold crossing.

The observed edge was sample 1553 at 4 MS/s. The host converts it to `1553 * 8000000 / 4000000 = 3106` nominal timer ticks, or 388.250 us on the reported RP2350 timebase. The frozen result is therefore +11 ticks, outside its two-sample-plus-six-tick (10-tick) tolerance. The revised calculation obtains a relative scale from the span between the first and last paired W_H rises, independent of U_H but not an external clock calibration. It does not fit or remove trigger phase and does not change the original verdict or tolerance.

| Archived first failure, seed 42 | Expected / observed ticks | Observed sample index | Relative scale | Frozen / scale-only residual, ticks |
| --- | --- | ---: | ---: | --- |
| 20 kHz center, U_H frame 8 rising | 3095 / 3106 | 1553 | 1.003604769 | +11 / -0.157 |
| 20 kHz edge, U_H frame 0 falling | 104 / 124 | 62 | 1.002500000 | +20 / +19.740 |
| 1 kHz center, U_H frame 2 falling | 19872 / 19951.790 | 699 | 1.003739877 | +79.790 / +5.471 |

At 20 kHz center the endpoint quantization bound on the scale is about 185 ppm (one 2-tick sample over the reference span); the implied W_H intercept is -1.12 ticks. At 1 kHz one sample is 28.543 ticks and the scale quantization bound is about 132 ppm. This accounts for the long-vector displacement without increasing the bound, but does not isolate which oscillator differs from nominal. The short edge-aligned control has a much shorter reference span (2500 ppm quantization bound) and a W_H intercept of +21.02 ticks. Its first U_H fall still differs by +19.74 ticks under scale alone, about 2.47 us. A phase offset is evident, but the archive cannot distinguish initial PWM enable timing from trigger-origin behavior. The repeat measured sample 63; no edge-aligned firmware fix is claimed.

## Final U_H edges

Archived captures reported `done`, with exact RLE length checked by the decoder. They retained only edges inside the scoring guard, not the raw runs, so they do not establish what the final samples contained. The new runner reserves 128 more packed samples with the same waveform, sample rate, trigger and decoder. It records the full RLE and DWT results, while preserving the comparison against the original window. Each extended trace was complete with zero overrun. Both fresh held-out attempts showed the final rise:

| Nominal Hz | Frozen / extended sample count | Frozen final rise, nominal sample | Raw final rise on repeat |
| --- | --- | ---: | --- |
| 10000 | 7848 / 7976 | 7813.489 | 7841, 7843 |
| 15000 | 7476 / 7604 | 7443 | 7468, 7471 |
| 20000 | 5600 / 5728 | 5575 | 5595, 5595 |

At 20 kHz the old strict scoring limit is sample `5600 - 10/2 = 5595`: the rise is captured but excluded. At 15 kHz the old limit is 7471, and one repeat landed exactly there. The fresh observations support cutoff/guard loss, not an omitted TIM1 transition; they do not prove the unretained contents of the old captures. Frozen long mismatches remain at all rates, including on fresh fixed and held-out 10/15/20 kHz vectors. The earlier two short 20 kHz center edge passes still stand; their 125/250 ns dead times remain inconclusive. W_L/PB1 remains unwired and unobserved. No physical cross-line skew is claimed.

## Reverse receiver preparation

The exact `logic` SRAM image (SHA-256 `b1d20e862baccc1cbac64a21d3e58cc9f02fdf119d057a40a1fcf848c73884ed`) exercises GP7/PA7/TIM3 CH2, GP8/PA8/TIM1 CH1, and GP9/PA9/TIM1 CH2. The recorder lacks GP10/PA10 and GP15/PB0 timer handling, and GP11/PB6 is not W_L/PB1. The first emulator attempt overflowed by rereading uncleared CCxIF. The corrected model clears the flag when the input CCR is read; a native TIM3 test failed before and passed after the fix. The same binary then recorded period spacings of 8000/1600/800/533/401 ticks on each of the three pins for injected 1/5/10/15/20 kHz pad vectors (20 kHz injection rounded to 401 ticks by emulator stepping). These are separate timer interval checks, not a shared timebase or physical results.

No physical reverse rates were attempted: the installed bounded output requires SWD-verified lock masks for all 16 receiver pins, while the existing recorder only locks selected GPIOA pins. A compatible receiver must configure and lock both banks, publish its supported CCR routes and flag limits, and pass exact-image replay before bench arm. No admission bypass or firmware installation was used.

## Reproduction and recovery

Run `node --test host/tests/carrier-reference.test.js` and `ctest --test-dir build/cortex-emu-check --output-on-failure -R '^cortex_emu_basic$'`. For the receiver, run `make -f targets/stm32f103c8/sram-agent/Makefile OUT_DIR="$PWD/build/center-carrier-physical-candidate" logic`, then invoke `node tests/replay_rp2350_pad_timing.cjs ELF ROM ROM_ELF LOGIC_AGENT_DIR --profile-a-receiver` with the original ROM and installed ELF. For forward repeats, use the original campaign's `carrier-forward-bench.mjs` command with the unchanged baseline, a fresh report file, and `--rate=10000`, `--rate=15000` or `--rate=20000`. Reprocess archived `lines` via `carrierClockDiagnostic(lines, sampleHz, divergence.uncertainty)` exported by `host/tools/carrier-reference.mjs`; use `synchronousEdges(runs, capture.count, 0x8780)` on the fresh records to audit sample indices.

Each of the 12 new physical trials restored scratch SRAM, exact observer bytes, fresh mailbox acknowledgement and flash lock. Each session ended with correct Master INFO and all 16 HIL pins passive. Experimental drive and reset-to-output-disable limitations are unchanged. Raw captures remain outside Git in `build/center-carrier-physical-candidate`:

| Report | SHA-256 |
| --- | --- |
| `tail-10000.jsonl` | `0e1228d8b1793b86ed600440757fc6ad2fb58465e893eb0b0df88f0c1e95ddde` |
| `tail-15000.jsonl` | `38d53f0c7f0b737259e59004ceedcae7a361c993951e4ef486572b210a93501e` |
| `tail-20000.jsonl` | `f7858c4c4ae4ee4481c5f37e9ea684527201b24a33a1a298f8937085e6ae7c0e` |