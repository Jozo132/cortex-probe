# Scheduled I/O candidate evidence

Candidate `aea81a9b7aec1f5202c8e14a`, RP2350A A2 probe `06CA3118C2203560`. The retained installer UF2 matched the archived candidate UF2 byte for byte (`cbfe8ffa18409325a6a6ee48c4b2b4d2ac198a256983a8b306eeb1cf38f84494`). The archive is local and ignored: `build/evidence-archive/macro-aea81a9b7aec1f5202c8e14a/`.

| Artifact | SHA-256 |
| --- | --- |
| Probe ELF | `f3504547ec8b5fd6ff6739cfedb5ec5af6af91e5fa9bb0ff8915910e70934b6a` |
| Retained release macro ELF | `30787ef38f8ed9c4a16a04be1f5bbff0d908ccd34819142250b883f09ca6a861` |
| Retained release macro package | `5413fde79cda63779fdfb9ac6d74013bfa3c947d10badce09de0a5a547c7d1dd` |
| Retained fixture runner | `2934e704cd4f02e00ac63edec34403a0a002df951373f211a150a3ccc0e563a5` |
| Profile A fixture descriptor | `c793249b65bd85df3055609deaf5f466508a5e5f51c67d0d577e4a29aeb15a4d` |
| A2 emulator ROM | `196c503fbb17b2ad21a1f496574786af698f9376af9a5f79e5e75293c9e12191` |
| A2 ROM symbol ELF | `2e6c18e80a970f920e318282d4764efed25b6d5311c96f8b6b0129608b2bf2c5` |
| Cortex-emu WASM used for replay | `3287e0cee7a2e8cd5a4670d663d8d60651566370d0733e0e5e605cc50d93cd68` |
| Raw TIM1 timing capture | `f67e74288cf8d587a07a2e929eb0e55dc62755d050365d0ca5e9aff6ebbc5614` |
| Raw TIM1 release capture | `7b76ccb55efdd6355f1ec287e0b722eb895f0db0640886ac4f72ef01b33ff74c` |

The timing and release runs reused the same output paths for the separately linked macro. Only the release package is retained and identified byte for byte; the timing package cannot be verified from the reports. The ROM hash describes the emulator input, not a readback of the installed mask ROM.

## Replay

```sh
archive=build/evidence-archive/macro-aea81a9b7aec1f5202c8e14a
node tests/replay_macro_tim1.cjs "$archive"
node tests/replay_rp2350_macro.cjs "$archive/cortex_probe.elf" "$archive/A2.bin" \
  "$archive/A2-arm.elf" "$archive/macro-checkpoint2.bin"
node --test tests/macro_timed_sdk.test.mjs
```

Cortex-emu at `55aa4d054a628d77bfb9ddbcd8a1419e5b40cc29` starts the exact ELF with pre-enabled XIP, calls the A2 ROM, starts core 1, enumerates USB, returns the candidate's Master INFO and commits the retained package inactive via the production dispatcher. First divergence: real SWD receiver preflight reports `SWD transfer and resynchronization failed`, before a timed start. No PIO/IRQ/watchdog trajectory was observed in that replay. A modeled SWD peer and both GPIO routes are needed; skipping the receiver admission or replacing the production backend is not an equivalent replay.

## Timing

CH2 source capture reads 5004 every PWM period (20000 ticks); CH4 falls and CH3 rises are paired in order in the same period for the ordinary pulse groups. The final idle fall/rise `5902/6089` is a stop-shortened width of 187 ticks; it is not an ordinary sample. The remaining 502 us group was 496–500 ticks (18 idle, 18 loaded) and the 902 us group was 894–898 ticks (17 idle, 17 loaded), with nominal 1 us TIM1 resolution, zero capture overruns, and zero reported deadline misses. Capture streams carry no PWM period index, so source counts alone cannot identify individual omitted periods.

The contract is **exact representable ticks relative to the PIO run epoch**, not nearest-grid rounding and not a minimum physical edge-to-edge delay across independent clock domains. Both requested offsets take a `6 + 4n` sampled input timestamp to `8 + 4n`, so nominal scheduling-grid rounding contributes zero. Under synchronized state-machine launch, the input sample phase contributes zero to less than four probe microseconds of wait, not a negative offset. The negative nominal differences therefore are not explained by rounding; clock ratio, effective input/output threshold timing, and any launch or timestamp phase error remain to be separated. The two group centers are 398 ticks apart for 400 requested probe microseconds; this is suggestive, not an independent clock calibration.

Discriminating trial on the installed firmware: interleave the two existing delays and a much larger on-grid delay below the scheduler horizon, keeping the same output width. A clock-ratio error predicts a slope with delay; a fixed timestamp/launch offset predicts a common intercept. Repeat at distinct pulse widths as a second scale check, and retain probe timestamps and exact macro artifacts. Keep differences below one TIM1 tick unresolved.

## Release

The stall streams contain independent CH3 and CH4 arrays, not absolute cross-channel event order. First asserted fall `18501` and first release `273` imply 1772 ticks modulo 20000; the later pair `19931/8322` implies 8391 ticks modulo 20000. Staged `31936/236` and queued `31955/270` imply 28300 and 28315 ticks modulo 60000. Each may include additional whole wraps. The staged request does not publish at all; the earlier queued request cannot explain the late transitions at its original requested phase. No recorded channel marks watchdog entry or reset, and PA10 alone cannot distinguish active drive from a reset bias.

Before cutoff, selected PIO value and output direction feed IO_BANK0, with open-drain OUTOVER forced low. The timer IRQ forces OE low and disables the pulse SM; this is separate from watchdog reset. RP2350 register reset definitions give GPIO10 CTRL `0x1f` (null function) and pad `0x116` (ISO and PDE set). The SDK watchdog selects broad reset domains. During restart, a reset pull-down opposing the STM32 weak pull-up is one candidate, not proof; isolation/alias, boot ordering and receiver threshold matter. Firmware then configures the pad passive with pulls disabled. Model and trace raw PIO output/direction, function and OUTOVER/OEOVER, effective pad OE and pulls, IRQ entry, watchdog reason, and first passive setup separately; a resolved low with OE off is not an output pulse.

Discriminating trial: compare staged stall (no publish) with an equivalent watchdog reboot with D10 never granted. A reset-bias explanation predicts a late dip in both, time-locked to reset, and suppression when a verified stronger weak pull-up is fitted; a stale PIO drive predicts asserted OE and no dip in the no-grant reset control. The staged test runs on the installed image. A comparable no-grant watchdog reset needs a supported reset trigger or a separately authorized instrumented candidate; a BOOTSEL handoff is not equivalent. For lease expiry, test separately with a short cooperative lease and an accepted pulse ending near the run/lease deadline; admission already rejects windows extending beyond the run deadline, so do not call that rejection observed expiry release. No new install is authorized.

## Follow-up on the installed image

### Matched watchdog control and decision

Timed drive remains experimental. The fixture did not remain electrically
passive at PA10 through the callback-stall watchdog recovery sequence. Silicon
does not provide an independently timestamped probe OE or reset transition in
these captures, so the post-cutoff electrical source and release bound remain
unqualified.

On probe `06CA3118C2203560`, the original image remained installed. A separate
input-only SRAM module read RP2350 `WATCHDOG_REASON` at `0x400d8008` or called
the retained `probe_watchdog_begin_drive` Thumb entry at `0x100004e1`, which
uses `watchdog_enable(20, false)`. Three consecutive no-grant trials used the
same PA10 pull-up and TIM1 capture as the staged/queued comparisons. D10 was
verified passive before and after, and was never granted during these trials.
The initial reason was 0, and timer reason 1 was read after each reset.

| Trial | PA10 fall/rise TIM1 counts | Low width modulo ARR+1 |
| --- | --- | --- |
| No reset, before and after | No edges in either control | None |
| No-grant watchdog, three trials | 22438/50733; 22225/50304; 22508/50713 | 28295, 28079, 28205 ticks |
| Granted staged and queued rerun | 31928/66; 31932/145 | 28138, 28213 ticks |
| Granted asserted rerun | 18503/287; 19935/8074 | 1784, 8139 ticks |

Hardware reason is sticky: reading 1 after a granted rerun or the trailing
no-reset control does not by itself identify a fresh reset. TIM1 timestamps
PA8 and PA10 edges independently of the probe, but uses separate modulo DMA
streams with no wrap epoch or watchdog marker. Host reconnect times are not
reset or OE timestamps. The no-grant lows reproduce the observation without
macro drive ownership; they do not identify a pad, bias, leakage, or supply
mechanism.

The ignored archive `build/evidence-archive/macro-matched-GuGK7x/` contains
the raw captures, diagnostic source, linked ELF, package, and runner.
`capture.json` SHA-256 is
`f24829451f62d002342b11c87effdeaa2e76245206f6e9fedc27d54a1257d32f`.
The verified postflight restored scratch SRAM, verified observer flash bytes,
flash lock and a fresh nonce, unloaded the module, and verified Master INFO
and all 16 data pins passive. No diagnostic firmware was installed.

### Exact retained image replay

The virtual target is driven through the emulator external GPIO API. The
exact ELF sent SWD header `0xa5` and sampled turnaround/ACK bits `0100`
(numeric ACK `001`). The 14-transfer preflight succeeded; the dispatcher
denied both incompatible receiver mode and unlocked flash. With both locks
valid, it accepted the run. The retained module produced one 403 us modeled
pulse in the normal scenario. Neither staged nor queued stalls enabled D10;
the modeled cutoff ISR forced OE low in both. In the asserted scenario,
modeled OE was forced low 56 cycles after entry to `cutoff_irq` and the
digital fixture sample returned high. All three modeled stalls subsequently
reported watchdog timer reset and reached firmware `main` and the first
TinyUSB service entry with OE passive.
The input sample reads low while the modeled reset pad is isolated; that is
not an observation of an externally driven electrical low.

The crossing request was rejected before any modeled OE assertion, and the
natural lease expired after a completed pulse with no further OE assertion.
Production admission requires the conservative pulse release timestamp at
or before the run deadline and the run deadline at or before lease expiry.
The unit regression covers equality and a one-tick crossing. This excludes
an ordinary accepted pulse window extending beyond expiry, not propagation
or IRQ latency at equality. The physical asserted-at-expiry release bound
remains unmeasured. The timing sweep remains a relative clock measurement;
no calibration correction was applied.

The ignored archive `build/evidence-archive/macro-sweep-AZghO3/` contains the raw capture, fixture runner, and new source/ELF/package archived before upload. Package SHA-256: `1f619f61f40d26c6d42acc6001aa46bbe08441bd34ce78be6e333cda8bc735ff`. ELF SHA-256: `4fcc0a8ce7ead91dcbdf29d0b5e657d8b3e146ff652a1abb0be7c757787764c9`. Raw capture SHA-256: `d3e3acd8d894fdfd3b72006fa0c865dfc2e93e975958e9043473321775372b7f`. Pass this directory as the second argument to `tests/replay_macro_tim1.cjs` after the original archive. The earlier timing binary provenance gap remains.

Five rotated/reversed rounds gave 35 accepted one-shot pulses with no exclusions, missed deadlines, DMA errors, or capture overruns. Requested/observed pairs in microseconds/ticks were 198/194–197, 502/497–500, 902/895–899, 1902/1893–1895, 3502/3487–3488, 5102/5082–5085 and 7102/7075–7077. The fit is slope 0.99665 ticks per requested probe microsecond, intercept -1.95 ticks, residuals -2.03 to +2.04 ticks (1.14 ticks RMS). The first 35-pulse sweep independently gave 0.99682 and -2.24 ticks. This separates a reproducible scale term from a fixed term, but does not assign either to a specific clock or hardware stage. Probe reported 150 MHz sys/peripheral and 48 MHz USB; target clock used nominal 8 MHz HSI (`RCC_CFGR=0`, `PSC=7`, `ARR=59999`). No sub-tick accuracy is claimed.

The locked PA10 pull-up read high with D10 never granted. The no-grant/no-reset control saw three D8 rises and no D10 edges. The verified installer cache has `PROBE_SYSTEM_WATCHDOG=OFF`; the passive ABI callback does not arm the drive watchdog. A passive nonreturning callback therefore cannot deliberately reproduce the same reset via that API on this build, and was not attempted. An instrumented candidate would need to arm the same reset path without acquiring D10, independently mark reset in the TIM1 capture, and preserve the verified observer. Compare it against staged stall and the no-reset baseline; a matching delayed low would rule out the necessity of a D10 grant, not identify its electrical source.

Two 250 ms cooperative leases expired naturally, with the expiry counter advancing once each, no STOP or renewal, and replay mode restored. The accepted 7999 us pulse measured 7973 ticks and completed before expiry; no additional edges appeared over six recorded stimulus periods. In the 10 ms run, the accepted-at candidate deadline plus width crossed the run deadline and returned `DENIED` with no D10 edge. Because the run deadline cannot exceed the lease, this is an admission check, not a separately exercised lease-only pulse crossing or a measured release latency at lease expiry. Observer bytes, fresh ACK, flash lock, candidate INFO, SRAM scratch restoration and all 16 passive HIL pins passed postflight. STOP and CDC-close widths remain 2168 and 2158 ticks.

Exact-ELF preflight: Master `0x0402` payload `00010000000000` drives SWD header `10100101` in wire order, then releases SWDIO. Turnaround and ACK samples were `0000`; expected ACK wire bits are `100` (numeric `001`), followed by DP IDCODE `0x1ba01477`. The expected Master reply `007714a01b` was `0300000000` (`BAD_ACK`). The USB fixture supplies no target responder, and the original RP2350 pad resolver accepted only local SIO and pulls. Local Cortex-emu commit `b3fba58` adds and tests generic externally driven digital pads in native and WASM. The Profile A target responder is still missing. Even after it is connected, the current PIO decoder rejects nonzero instruction delay fields and does not implement the candidate's full conditional-jump set; those are separate coverage gaps, not observed first failures in the production replay. Receiver and flash-lock checks remain intact.