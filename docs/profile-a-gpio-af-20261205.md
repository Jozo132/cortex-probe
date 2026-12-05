# Profile A GPIO and Alternate-Function Characterization, 2026-12-05

Starting `cortex-probe` HEAD: `4b3b7b84cb0ae6df7272b235c7b235c2cf23dd49`. Starting `cortex-emu` pin: `f7fc91cb4f0b488256982b34b24c8a6e1d3522a6`. Updated `cortex-emu` commit: `88318229bad96ef1da70fa0aea4fb57715e7bd4d` (WASM SHA-256 `6926e798ca21d041ebe9e91c0353dfbe657af2caabd4a338747de53c074653e7`).

One operator owned RP2350A BlackPill serial `06CA3118C2203560` (installed connected build `d8ddef73b9155bd2df1384cf`) on the soldered STM32F103C8T6 Profile A bench. Resident GPIO/AF agent binary (`targets/stm32f103c8/gpio-af-agent/`, 5.1 KiB) SHA-256: `58fe2bc95bb0f780dc8ff5b810a3b84ce24bfc13b5a62afad0714baa2ed7daf4`.

## Coverage Matrix Results

The machine-readable denominator [host/targets/profile-a-gpio-af-matrix.json](../host/targets/profile-a-gpio-af-matrix.json) enumerates 43 routes across all 16 Profile A HIL lines (`D0–D10 = PA0–PA10`, `D11–D14 = PB6–PB9`, `D15 = PB0`) from RM0008 Rev 21 Tables 43–56.

| Metric | Before `cortex-emu` fixes | After `cortex-emu` fixes |
| --- | ---: | ---: |
| Full campaign cases (primary, seed `539365893`) | 292 match / 59 mismatch / 0 inc | **352 match / 0 mismatch / 2 inc** |
| Held-out campaign cases (seed `3381557843`) | — | **352 match / 0 mismatch / 2 inc** |
| Matrix routes matched (of 43) | 13 | **36** (+ `ADC12.IN0_8.SW` in 566-frame baseline = **37**) |
| Timing-qualified PWM routes (RP2350 PIO) | 16 | **16** (all wired TIM1–TIM4 channels + CH1N/CH2N) |
| Matrix routes inconclusive | 0 | **2** (`I2C1` default PB6/PB7 and remap1 PB8/PB9: no external pull-ups) |
| Matrix routes blocked | 4 | **4** (`TIM2` remap01/11 JTAG pins, `SPI1` remap1 JTAG/unwired, `CAN1` no transceiver, `PWR.WKUP` breaks SWD) |
| Fresh 566-frame differential baseline | 558 match / 0 mismatch / 8 VREFINT inc | **558 match / 0 mismatch / 8 VREFINT inc** |

## Six Emulator Defects Found and Fixed (`88318229`)

1. **Thumb-2 16-bit ALU flags inside `IT` blocks (`cpu_thumb16.c`)**: `ORRS` and other 16-bit data-processing ops (except `TST`/`CMP`/`CMN`) inside an `IT` block erroneously updated APSR, skipping subsequent predicated stores (caught by `exti-swier-L0..L10`).
2. **STM32F103 `GPIOx_IDR` mode semantics (`periph_gpio.c`)**: `IDR` returned `idr | odr` regardless of `CRL`/`CRH`. Now analog (`CNF=00, MODE=00`) reads `0`, push-pull reflects `ODR`, open-drain pulls low on `ODR=0` and releases on `ODR=1`, and floating input reflects external `IDR`.
3. **`AFIO_MAPR` register (`periph_misc.c`)**: Offset `0x04` of `0x40010000` was unimplemented; now stored for STM32F103.
4. **`USART1_REMAP=1` PB7 RX (`periph_uart.c`)**: USART1 RX now routes to PB7 when `AFIO_MAPR.USART1_REMAP=1` (verified with PB6 TX / PB7 RX while PA9 remained idle).
5. **TIM1–TIM4 Input Capture, `TIM2_ETR`, and `TIM1_BKIN` (`periph_timers.c`, `cortex_emu.c`)**: Wired STM32F103 GPIO edges to IC1–IC4 on all 14 wired channels, TIM2 external clock mode 2 on PA0, and TIM1 break input on PA6 (`TIM1_REMAP=01`, clearing `BDTR.MOE` and setting `SR.BIF`).
6. **ADC1 multi-channel `SCAN` + `TIM3_TRGO` + `DMA1_CH1` (`periph_adc.c`)**: Added `ADC_SQR2` (`0x30`) and sequence advancement across `SQR3`/`SQR2` slots `0..L` in `SCAN` mode (verified on 4-channel pattern `[IN0=4026, IN1=0, IN2=4024, IN8=4025]`).

## Throughput Breakdown

| Run | Unique cases | Total (ms) | Unique cases/s | Setup (ms) | Exec (ms) | Drain (ms) | Capture (ms) | Replay (ms) | Replay cases/s |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Primary full (`539365893`) | 346 | 7,485.01 | **46.23** | 3,802.33 | 737.43 | 882.63 | 738.76 | 320.44 | **1,104.73** |
| Held-out (`3381557843`) | 346 | 7,471.38 | **46.31** | 3,783.37 | 734.67 | 883.64 | 735.45 | 321.73 | **1,100.30** |
| Legacy 566-frame baseline | 566 | 25,126.71 | 23.22 | 739.61 | 24,378.77 | — | — | 7,306.17 | 77.47 |

The dominant bottleneck in the new campaign is per-phase SWD setup/upload (`3.8 s` across 3 phases = 50.8% of wall time); target execution (`0.74 s`), block drain (`0.88 s`), and RP2350 PIO capture (`0.74 s`) are sub-second. A–B–A controls passed 7/8 identically; the 1 difference (`aba-repeat-gpio-od-rel-D0`) is expected Hi-Z floating bus-hold on an open-drain pin with no pull-up (RP2350 A2 input leakage).

## Copyable Commands

```sh
# Build the resident GPIO/AF SRAM agent
make -C targets/stm32f103c8/gpio-af-agent OUT_DIR="$PWD/build/gpio-af-agent"

# Fast smoke run
node host/cli/gpio-af-campaign.js run --serial 06CA3118C2203560 --mode smoke --seed 539365893 --output build/gpio-af-campaign/smoke.json

# Full campaign + emulator replay
node host/cli/gpio-af-campaign.js run --serial 06CA3118C2203560 --mode full --seed 539365893 --output build/gpio-af-campaign/full.json
node host/cli/gpio-af-campaign.js replay build/gpio-af-campaign/full.json --output build/gpio-af-campaign/full-replay.json

# Single-case replay / minimization
node host/cli/gpio-af-campaign.js run --serial 06CA3118C2203560 --mode full --seed 539365893 --case-id tim1-bkin-pa6-partial --output build/gpio-af-campaign/single.json
node host/cli/gpio-af-campaign.js replay build/gpio-af-campaign/full.json --case-id tim1-bkin-pa6-partial
```

## Scope and Remaining Open Items

- **Silicon-calibrated**: All 16 GPIO modes (floating, pull-up/down, analog `IDR=0`, push-pull, open-drain low/release, `LCKR`), EXTI default + shared PA/PB port-mux + `SWIER`, all 16 wired TIM1–TIM4 PWM/OC channels (including TIM1 partial-remap CH1N/CH2N), all 14 wired TIM1–TIM4 IC channels, `TIM2_ETR`, `TIM1_BKIN`, USART1 default + PB6/PB7 remap + `CK`, USART2 default + `CK`/`RTS`, SPI1 master TX/MISO + slave RX, ADC1 `TIM3_TRGO` multi-channel `SCAN` + `DMA1_CH1`, and RCC `MCO` (8 MHz HSI captured at 20 MHz).
- **Open / Limited**: I2C1 open-drain transactions remain inconclusive on Profile A because PB6–PB9 have no external pull-up resistors (`GAF_STATUS_BUS_LOW`). Analog voltage accuracy (beyond rail endpoints), VREFINT virtual reference, and DWT microarchitectural cycle tolerances remain uncalibrated. Blocked routes (`TIM2_REMAP01/11`, `SPI1_REMAP1`, `CAN1`, `PWR.WKUP`) cannot be exercised on Profile A wiring.

Compact evidence: [evidence/stm32f103/profile-a-gpio-af-summary-20261205.json](../evidence/stm32f103/profile-a-gpio-af-summary-20261205.json). Raw captures remain in ignored `build/gpio-af-campaign/`.
