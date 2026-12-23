# N76E003 seeded peripheral qualification

2026-12-23. The N76E003AT20 ran 1,786 distinct test cases at nominal 3.3 V on the expanded fixture. The RP2350 programmed and verified each image byte for byte, captured timing signals in Observe, and read results from XDATA with native OCD. The fixture and CONFIG stayed unchanged. The Nu-Link was disconnected. [Seed counts, image hashes and timing data](seeded-peripherals.json)

## Tandem results

Each Timer 0/1 and GPIO case returned five bytes. Timer cases compared raw registers, overflow flags and, where applicable, interrupt order and stacked return PC. The emulator ran the same APROM image as silicon. Six training seeds exposed defects. Four additional seeds checked the revised model.

| Case family | Original matches | Corrected training matches | Held-out matches |
| --- | ---: | ---: | ---: |
| Rollover, internal-clock modes 0–2 | 117/144 | 144/144 | 96/96 |
| Stop and restart around prescale and overflow boundaries | 104/144 | 144/144 | 96/96 |
| Live writes to counter bytes and clock selection | 95/144 | 143/144 | 95/96 |
| Dual timer interrupts, short reloads and priority combinations | 74/144 | 137/144 | 91/96 |
| Digital GPIO on the connected fixture | 137/144 | 137/144 | 93/96 |

The model now increments all eight bits of TL in mode 0 while carrying into TH from bit 4. A masked TCON write preserves concurrent changes to untouched flags. Counter writes take effect before the final clock of the write instruction, and clock selection takes effect at the boundary. All 72 cases from the earlier timer interrupt calibration still match. Two live clock switch cases with mode 2 reload differed by one TL0 tick. Twelve short-reload or concurrent interrupt cases differed in return PC or counter readback and remain open.

## Special functions

| Block | Cases | Result |
| --- | ---: | --- |
| Timed access and benign SFR page selection | 90 | Exact silicon/emulator agreement. The second key required zero intervening NOPs. A three-clock protected write accepted one additional NOP and a four-clock write accepted none. |
| GPIO after an explicit low-to-high latch transition | 104 | Exact agreement on all sampled connected pins. |
| GPIO pad history | 104 | All 52 cases with a latch transition in quasi mode matched. The other 52 rose later on silicon after selecting quasi mode with a high latch. The repeated test gave identical digital samples across all 104 cases. |
| Timer 2 | 96 | Observed overflow, reload, compare and compare with auto-clear at all eight dividers. Flag polling, reference start and reference stop added 11–24 clocks relative to the programmed timer distance. |
| SPI master | 96 | Transfers completed in all combinations of four dividers, four clock modes and both bit orders with three seeded payloads. The measurements include flag polling. They cover completion timing on the idle fixture. |
| PWM0 | 96 | Measured both alignments, four prescalers, both polarities and seeded period/duty pairs. GPIO-poll widths were within 8 SYSCLK cycles of the nominal high interval. Period residuals ranged from −16 to +7 clocks. A separate RP2350 capture measured 253–254 samples per period at 2 MS/s for the center-aligned reference configuration. |

On GP7, the RP2350 observed 7–8 samples from the marker to the pad's digital rise when firmware set the latch after selecting quasi mode. It observed 54–55 samples with the latch already high, across 16 complete windows per case. Sample spacing was 62.5 ns. These values include the firmware instructions between the marker and the pad action. They describe the measured fixture load and input threshold. The emulator models digital state and has no analog rise-time model. [N76E003 datasheet, GPIO and timed access](https://www.nuvoton.com.cn/export/resource-files/DS_N76E003_EN_Rev1.10.pdf)

## Coverage limits

- Timer 2, PWM, and SPI observations are hardware-only. The target model still lacks their register and state-machine implementation. Timer 2 capture routes, reload/clear interactions, noise filtering, PWM complementary and synchronized modes, dead time, brake release, buffered live updates, and SPI simultaneous traffic still need model and silicon comparison.
- Available input pins support Timer 1 external counts, gates, input capture and pin interrupts. P0.5/T0 is unwired. SPI and I²C peer traffic, UART receive and clock stretching need a controlled peer or probe stimulus. UART1 shares both debug nets and needs separate capture and debug phases.
- The ADC bandgap and comparator, PWM-triggered ADC, external analog thresholds, power-down and wake timing, watchdog reset and brown-out ramps need additional stimulus or instrumentation. CLKOUT, system clock switches, clock dividers, dual DPTR, SFR banking beyond the tested page bit, and IAP are distinct qualification items. Flash program/erase timing would require a dedicated writable flash test region.
- The completed timer measurements support calibration of the tested cases. Remaining races, register transitions and analog settling prevent a general WCET or response-time bound. RTA also needs justified deadlines, minimum interarrival times, blocking and interrupt-masking bounds for the application. This fixture supplies evidence at one supply and oscillator setting.

The bench checkout retains the generators, APROM images and per-case reports in `build/n76e003/seeded/`. `make.py` reproduces the six training seeds. Its explicit seed parameters are `0x33b5 0x2400bc 0xb71534 0x97e76` for the held-out campaign. `special.py`, `gpio.py` and `gpio-history.py` generate the special-function images. `run.mjs <probe-serial> <batch>...` flashes and compares the listed batches. `run.mjs offline <batch>...` replays the emulator without flashing. `summarize.py` regenerates the compact record from the captured reports.
