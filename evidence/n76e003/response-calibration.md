# N76E003AT20 peripheral discrepancy closure and response calibration, 2026-12-25

This follow-up resolves the remaining Timer 3, PWM, ADC and concurrent peripheral discrepancies from the [December 24 peripheral calibration](peripheral-calibration.md) and calibrates isolated and preemptive timer response through `RETI` on the physical fixture. Compact counts, masks, image digests and XDATA record hashes are in [response-calibration.json](response-calibration.json).

## Fixture and verification

The RP2350A BlackPill probe `CF6088FCDF03D1A3` ran firmware build `n76e003-gpio-exit` with the saved [passive AT20 policy](../../host/targets/n76e003-at20-gpio.json) (`outputs: 0`, GP15–17 on RST/ICPDA/ICPCK, GP0–14 passive). The target reported DID `3650`, CID `da` and CONFIG `ef fe ff ff ff` at nominal 16 MHz HIRC and 3.3 V. Each programmed APROM image was verified by ICP readback, executed after ICP exit, observed passively at 2 MS/s (8,192 samples) on GP0, and read back from XDATA via native OCD after checking the seed and completion marker (`0xa7`). After the runs, all 18 probe GPIOs (GP0–17) verified passive with zero output enable or active driver and the saved fixture policy unchanged. No backup/recovery of target flash was requested or performed.

## Discrepancies resolved

Replaying the 176 archived images (8,280 five-byte records) against `tools/cortex-emu` revision `79c55c4` increased exact five-byte matches from **7,061** to **7,104** and closed the targeted peripheral gaps:

| Area | Resolution in Cortex-emu | Silicon agreement | Remaining limits |
| --- | --- | --- | --- |
| Timer 3 | Latched terminal-count carry on SYSCLK restart (`f188cd1`) and delayed running `T3CON` overflow flag readback by one SYSCLK while preserving IRQ and stop collision timing (`99b3eec`). | 64/64 isolated latency (up from 61/64), 48/48 stop sweep, 42/42 terminal-count restarts (`restart26`), 80/80 flag reads across dividers 1–8 (`flag26`), and 1,792/1,792 concurrent Timer 3 bytes. | Prescaled restart carry and flag-read boundaries above divider 8 remain unqualified. |
| PWM and brake | Evaluated the ADC comparator between conversions (`442890e`), tracked PWM launch, buffered loads, Timer 1 dead-time conversion and compare timing (`ad5bc09`), sequenced cold-start `LOAD` and P1.4 GPIO brake boundaries (`45893be`), and gated immediate stopped load on zero phase after `CLRPWM` (`79c55c4`). | 544/544 archived routed snapshots (up from 142/544), 80/80 archived brake cases, 48/48 `brake26`, 40/40 `brdelay26`, 68/68 cold/first-period (`cold26`, `first26`), 240/240 SYSCLK startup (`pstart26`), 216/216 Timer 1 startup (`tstart26`), and 156/156 post-`CLRPWM` restarts (`fixed26`). | Asynchronous external fault latency and arbitrary live reconfiguration remain open. |
| ADC | Distinguished driven AIN4 rails (29 clocks high, 30 clocks low) from undriven/intermediate software conversions (32 clocks, `618c9e6`). | 80/80 `adcphase25`, 80/80 `level26`, 1,791/1,792 archived concurrent ADC status bytes (the single residual varied between busy and complete on repeat). | Undriven AIN4 transitions vary between clocks 31 and 32 (`adc26` 115/120, `phase26` 119/120); internal bandgap polling varies between 43 and 52 clocks (261/288 in `adc-all-ain`). Analog accuracy needs calibrated stimulus. |
| Concurrent peripherals | Combined Timer 3, PWM and ADC fixes. | 1,749/1,792 archived exact (1,791/1,792 excluding TCON external pin flags `IE0`/`IE1`), plus 128/128 new defined-input concurrent cases (`stable26-0..3`) exact on all five bytes. | External interrupt pin flags on floating inputs remain masked in archived runs. |

## WCET and RTA calibration through RETI

### Isolated Timer 0–3 response (256 measurements)

Four images (`end26-0` through `end26-3`, 64 cases each across 24–55 programmed ticks and `NOP` vs `MUL AB` foregrounds) redirected the stacked return PC to a landing pad (`CLR TRx; RET`) so the SYSCLK reference counter included `RETI`. All **256/256** reference counts matched Cortex-emu exactly.

| Timer | Vector | Service WCET (clocks) | Instrumentation overhead | Max observed response | Conditional RTA (B=3, J=6, T=128) |
| --- | --- | ---: | ---: | ---: | ---: |
| Timer 0 | `0x0b` | 19 | 3 | 28 | 28 |
| Timer 1 | `0x1b` | 19 | 3 | 28 | 28 |
| Timer 2 | `0x2b` | 18 | 5 | 26 | 27 |
| Timer 3 | `0x83` | 18 | 5 | 27 | 27 |

The six-clock release allowance preserves one clock of margin for Timer 2 (observed five clocks). The three-clock blocking value applies only to the tested `MUL AB` foreground without interrupt masking or repeated interrupt-control writes.

### Preemptive two-timer response (64 measurements)

A live two-timer preemption image (`preempt26`, 64 cases) ran Timer 2 (`0x2b`, priority 1) against Timer 3 (`0x83`, priority 0, programmed at 32 ticks) across 32 relative phases (`t2 = 24..55`) under `NOP` and `MUL AB` foregrounds, stopping Timer 0 at the landing pad after Timer 3's `RETI` (8 clocks of startup and stop instrumentation). All **64/64** five-byte silicon records matched Cortex-emu exactly.

* Under `NOP` foreground, max observed Timer 3 response was **45 clocks** (44 when Timer 2 preempted inside Timer 3's ISR; 45 when Timer 2 fired just before Timer 3 and `RETI` forced one foreground `NOP`).
* Under `MUL AB` foreground, max observed Timer 3 response was **50 clocks** (46 when preempted inside Timer 3's ISR; 50 when Timer 2 returned via `RETI` and 8051 hardware executed one 4-cycle `MUL AB` foreground instruction before accepting the pending Timer 3 interrupt).
* Running `analyzeFirmware` on `preempt26.bin` with `blockingCycles: 3` and `periodCycles: 128` profiled Timer 2 at 16 cycles and Timer 3 at 38 cycles (inclusive of nested preemption) and produced conditional RTA bounds of **25 clocks** (Timer 2) and **63 clocks** (Timer 3), conservatively covering the 50-clock silicon maximum.
* Because 8051 hardware executes one foreground instruction after `RETI` before accepting a pending lower-priority interrupt, non-nested multi-timer RTA must include that post-`RETI` foreground instruction in the blocking or interference budget (the default 11-clock blocking allowance in `scripts/wcet.cjs` yields 55 clocks >= 50 for this workload).

See [n76e003-timing.json](../../tools/cortex-emu/coverage/n76e003-timing.json) and [n76e003-peripheral-evidence.md](../../tools/cortex-emu/coverage/n76e003-peripheral-evidence.md) for the corresponding emulator records.
