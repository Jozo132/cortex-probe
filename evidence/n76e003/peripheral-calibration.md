# N76E003AT20 peripheral calibration, 2026-12-24

The [comparison counts and hashes](peripheral-calibration.json) cover 8,280 five-byte records in 176 APROM images. Native Cortex-emu completed every image. **7,061 records matched all five bytes.** The 8,280 cases include 5,726 archived records and 2,554 new captures. The denominator counts test cases, not uniquely reachable hardware states.

## Fixture and integrity

The RP2350A BlackPill probe `CF6088FCDF03D1A3` ran build `n76e003-gpio-exit` with the [passive AT20 policy](../../host/targets/n76e003-at20-gpio.json), host 0.1.0, native ICP and OCD. The target reported DID `3650`, CID `da` and CONFIG `ef fe ff ff ff`. GP15–17 were reset, data and clock. The probe stimulus mask stayed zero. Nominal conditions were 16 MHz HIRC and 3.3 V. No independent voltage, temperature or clock calibration was made.

Two complete 18,432-byte reads agreed before testing. Programming was confined to APROM below `4400h`. The host checked image readback, the 1 KiB LDROM and CONFIG. Each completed workload wrote a seed and completion marker to XDATA before OCD readback. The target was restored after the runs. Full flash matched the original SHA-256 in the JSON, the fixture policy matched and no probe pin retained a driver or output enable.

The original 169-image plan reached 7,892 cases. The final population replaces 80 divider cases whose result writes could use the wrong DPTR and 544 PWM cases whose page-1 writes targeted the wrong duty registers. The corrected generator reselects DPTR0 before storing results and writes PWM4/5 through CCh/CDh and C4h/C5h. Superseded records are excluded. The initial brownout marker timeout was repeated with longer settling. Seven additional images supplied 388 checks of vector timing, ISR completion, flash counter wrap, Timer 3 stopping and ADC launch.

For each family, hash the concatenation in ascending image name and then case order of the binary image SHA-256, zero-based unsigned 16-bit little-endian case index and five observed bytes. The local reports were checked against image digests, seeds, ordered parameters, fixture, serial and sample counts. Raw images, runners and repeated captures remain outside Git. The compact record supports comparison and does not reconstruct the raw traces.

## What agreed

| Mode | Physical comparison | Remaining limits |
| --- | --- | --- |
| Input capture | 1,458/1,458 single and 576/576 parallel records matched including the second edge after reload. | GPIO-generated transitions, nine mux routes, three channels. No independent asynchronous edge source. |
| Interrupt load | All 1,250 combinations matched order encoding, source mask and recorded PC bytes. All 240 earlier dual-timer records also replayed exactly outside this population. | Four timer sources, two relative start phases and four priority levels. The order byte is a rolling encoding, not an instruction trace. |
| Concurrent peripherals | 1,709/1,792 exact. Excluding the external interrupt bits from TCON gives 1,749/1,792. | Timer 3 and ADC status still differ in 12 and 31 cases respectively. |
| SPI and I²C | 512/512 SPI burst and 988/988 I²C divider records matched, including polling. | Idle MISO and address NACK, without a responding bus peer. Polling does not establish sub-poll bounds. |
| Clock and DPTR | 80/80 divider and dual-pointer records and 32/32 internal switch records matched. | Register state and system cycle counts only. Wall time through a switch remains unqualified. |
| ADC | All 80 launch status triplets and 112 external trigger count and status triples matched. Software polling matched 261/288 times across AIN0–7 and bandgap. | Analog result bytes differ from nominal values. Two software comparator bytes differed. No calibrated analog stimulus. |
| Wake and brownout | 24/24 wake mode and reload pairs, 128/128 brownout levels and mode bytes, 105/128 BODCON0 bytes matched. | Nominal LIRC timing, external pin flags and sampled transition times differ. The slowest timer measurements wrap. Supply ramps, reset and sleep are untested. |
| PWM and brake | The P1.4 pin brake matched all 40 FBD reads. ADC brake matched 24/40. The P0.5 output bit matched 72/80 observations. | Just 142/544 PWM snapshots matched both routed output samples and PWMCON0 after masking P0 with 3Bh and P1 with 37h. LOAD phase, startup and brake latency remain unresolved. |

## Waveforms

The 160 marker captures used 8,192 samples at 2 MS/s (500 ns). Sixteen PWM captures used 8,192 samples at 8 MS/s (125 ns) on GP0–10. GP0, 1, 2, 3, 4, 5, 6, 7, 9 and 10 observed PWM3, 5, 2, 4, 3, 2, 1, 0, 1 and 5 respectively. GP8 was outside this route set. Each selected channel had complete high and low intervals.

The PWM table records independent, complementary and synchronous modes (0–2), both alignments, prescale exponents 0 and 3 and optional complementary dead time. The native comparison followed the same setup with a one-clock NOP stream in place of the terminal idle jump. Partial end intervals were discarded. Across 160 route/configuration pairs the largest absolute high-width residual was 1.071 samples after scaling the simulated duty ratio by the mean observed period on each route. Normalization removes oscillator rate differences. It does not qualify absolute frequency. Sampling alone can shift an interval by one sample. No independent probe timebase uncertainty or overflow stress measurement was available. All buffers had the requested length. Treat limits inside the uncertainty as inconclusive.

## Timing analysis

* The isolated handler stopped Timer 0 at entry and recorded its stacked PC. Timer 2 matched 64/64, Timer 3 matched 61/64. At programmed distances 17, 18 and 19, Timer 3 returned reference counts 15, 17 and 17 versus 32, 33 and 37. The separate stop sweep matched 48/48.
* The completion workload started Timer 0 before the tested timer. Each handler stopped its own timer, cleared TR0 and executed RETI. All 128 reference counts, timer controls and stack pointers matched. TCON differed by IE1 throughout. The reference count minus the programmed distance was 17–20 clocks for Timer 2 and 18–21 for Timer 3. This interval includes startup and excludes RETI.
* Each WASM profile observed 64 ISR entries. The measured and hybrid service costs were 16 cycles including entry and RETI. For one annotated task at a time with a 256-cycle period, a six-cycle release allowance and eleven cycles of blocking give a **conditional 33-cycle response estimate**. The period is an analysis assumption. The hardware reference alone cannot establish that bound.
* APROM scratch page `4300h–437fh` returned 28 exact records at SYSCLK and four at SYSCLK/12. Erase read 15,405 raw ticks and 6,745 prescaled ticks, resolving one wrap to 80,941 clocks. Programming read 346 and 28 ticks. Subtracting twelve clocks of sequence overhead gives observed stalls of 80,929 and 334 clocks. These are single-board observations. Clock changes and APROM updates invalidate fixed-clock or fixed-image analysis.

See the [emulator calibration](../../tools/cortex-emu/coverage/n76e003-timing.json) and [capability inventory](../../tools/cortex-emu/coverage/n76e003-matrix.json) for the corresponding model and remaining exclusions.
