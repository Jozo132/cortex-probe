# Profile A Downstream Firmware Prediction & Timing Calibration, 2026-12-05

## 1. Reconciliation of Previous Milestone

- **`cortex-probe` commit**: `4c009fb80afc6393e81bfacaf80dc2e97142c13b`
- **`cortex-emu` commit & committed submodule pin**: `88318229bad96ef1da70fa0aea4fb57715e7bd4d` (from `f7fc91cb4f0b488256982b34b24c8a6e1d3522a6`)
- **351 vs 354 case count**: The pre-fix replay (`build/gpio-af-campaign/full-replay-before.json`, `292 match / 59 mismatch / 0 inc = 351`) was run against `full-physical.json` (**351 cases**: 343 unique + 8 A–B–A controls). Before the final run (`full-final.json`, **354 cases**: 346 unique + 8 A–B–A controls), 3 cases were added to close the remaining newly-testable matrix routes: `spi1-miso-pa6-master-sample` (`SPI1.MISO.PA6.DEFAULT`), `gpio-float-driven-all16` (`GPIO.INPUT_FLOAT.ALL16`), and `usart2-rx-rts-pa1` (`USART2.CTS_RTS.PA0_PA1`).
- **Route coverage denominator (43 routes)**: 36 matched in the GPIO/AF campaign + 1 (`ADC12.IN0_8.SW`) in the 566-frame baseline = **37 matched**, **2 inconclusive** (`I2C1` default & remap1 without external pull-ups), **4 blocked** (`TIM2_REMAP01/11`, `SPI1_REMAP1`, `CAN1`, `PWR.WKUP`).
- **Released open-drain without pull-up (`gpio-od-rel-*` / `aba-repeat-gpio-od-rel-D0`)**: `CRL`/`CRH` nibble (`0x6`, GP OD 2 MHz) and `ODR` bit (`1`) are deterministic and strictly checked; the sampled `IDR` logic level (`val0`) is Hi-Z indeterminate on Profile A (subject to RP2350 A2 input bus-hold leakage) unless an external pull-up is independently established.

## 2. Training-Only DMA1 Timing Calibration (`b1c86f7a`)

Calibrated strictly on `evidence/stm32f103/sram-dma-fixed-20261205.json` (8 MHz HSI, undivided AHB, 32-bit MEM2MEM SRAM-to-SRAM transfers, CPU polling `DMA1_ISR` in SRAM, 0-cycle repeat spread across `A-dma-fixed` and `A-dma-fixed-repeat`). Raw DWT read overhead remains explicitly visible: `6` cycles on `sram-dma-fixed-20261205.json`, `3` cycles on `profile-a-expanded-dma-20261205.json`, and `3` cycles in `cortex-emu`.

Change in `cortex-emu` (`b1c86f7a0cdfdb1afccfedd62267f182011f57cb`, WASM SHA-256 `9dcef90e69d77d11d533325e0084185a8436d361d14a804300934ef9c822afa2`): in `periph_dma.c`, pace `CORTEX_EMU_DEVICE_STM32F103` `MEM2MEM` transfers by elapsed HCLK cycles (6-cycle startup latency on `EN: 0→1`, `6.25` cycles/transfer via `[6, 6, 6, 7]` stepping). Peripheral-triggered DMA and all non-STM32F103 targets are untouched.

| Words (`N`) | Reps | Phys DWT ov | Emu DWT ov | Physical cycles | Pre-cal Emu | Calibrated Emu | Cal error |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 1 | 6 | 3 | 32 | 24 | 38 | +6 (+18.8%) |
| 2 | 2 | 6 | 3 | 102 | 48 | 76 | -26 (-25.5%) |
| 4 | 1 | 6 | 3 | 55 | 38 | 52 | -3 (-5.5%) |
| 31 | 2 | 6 | 3 | 456 | 160 | 440 | -16 (-3.5%) |
| 64 | 1 | 6 | 3 | 430 | 136 | 430 | 0 (0.00%) |
| 127 | 2 | 6 | 3 | 1,656 | 496 | 1,644 | -12 (-0.72%) |
| 255 | 1 | 6 | 3 | 1,628 | 472 | 1,620 | -8 (-0.49%) |
| 256 | 2 | 6 | 3 | 3,260 | 944 | 3,240 | -20 (-0.61%) |

Calibrated prediction interval: `±max(26 cycles, 2%)`. Deadlines falling inside `[pred - margin, pred + margin]` are classified `uncertain` (verified in `host/tests/downstream-predict.test.js`).

## 3. Frozen Prediction vs Silicon Verification (Two Synthetic Downstream Pairs)

Both scenarios are source-backed standalone SRAM firmware images (labeled **synthetic**) performing their own peripheral setup. Predictions were frozen and hashed **before** running either pair on silicon:
- Frozen prediction: [evidence/stm32f103/profile-a-downstream-prediction-20261205.json](../evidence/stm32f103/profile-a-downstream-prediction-20261205.json), SHA-256 `dfb0ee9ce4127ca3a9ad7e20d921e229b42d529559164a4f3be9a8277cf7e274`.
- Silicon verification: [evidence/stm32f103/profile-a-downstream-verification-20261205.json](../evidence/stm32f103/profile-a-downstream-verification-20261205.json) on serial `06CA3118C2203560` (build `d8ddef73b9155bd2df1384cf`).

| Scenario (synthetic) | Variant | Predicted verdict | Observed verdict | First divergence | Predicted cycles [interval] | Observed cycles | Timing error |
| --- | --- | --- | --- | --- | --- | ---: | ---: |
| `usart1-remap-rx` (PB7 19200 8N1 `0xA5`) | baseline (no `USART1_REMAP`) | `fail` | `fail` | `rxGot=0, rxByte=0x0` | — | — | — |
| `usart1-remap-rx` (PB7 19200 8N1 `0xA5`) | candidate (`USART1_REMAP=1`) | `pass` | `pass` | `rxGot=1, rxByte=0xA5` | — | — | — |
| `dma-deadline-width` (256 B, 1,000-cyc deadline) | baseline (8-bit, 256 xfers) | `fail` | `fail` | `elapsed > 1000` | `1,610` `[1577, 1643]` | `1,635` | `-25` (-1.53%) |
| `dma-deadline-width` (256 B, 1,000-cyc deadline) | candidate (32-bit, 64 xfers) | `pass` | `pass` | `elapsed <= 1000` | `410` `[384, 436]` | `419` | `-9` (-2.15%) |

Raw DWT read overhead on `dma-deadline-width`: `1` cycle on silicon vs `2` cycles in `cortex-emu`. Without DMA calibration, `cortex-emu` would have falsely predicted `pass` (~470 cycles) for the 8-bit baseline.

## 4. Regressions, Recovery, and One-Command Replay

- `cortex_emu_basic`: 1/1 passed; `build-tests`: **16/16 CTests** passed; `npm --prefix host test`: **111/111 host tests** passed.
- Existing fixed & held-out GPIO/AF replays against `b1c86f7a`: **352 match / 0 mismatch / 2 inconclusive** each (`1,202.61` and `1,164.13` cases/s).
- Fresh **566-frame physical baseline**: **558 match, 0 mismatch, 0 unsupported, 8 VREFINT inconclusive**.
- Final SWD liveness: exact observer bytes (`9f669355...`), fresh mailbox `1/1`, `FLASH_CR=0x80`, passive GPIO.
- **Open gaps**: I2C1 pull-up qualification (no external pull-ups on PB6–PB9), wiring/debug-blocked routes (`TIM2_REMAP01/11`, `SPI1_REMAP1`, `CAN1`, `PWR.WKUP`), analog mid-scale/VREFINT calibration, and non-MEM2MEM peripheral DMA timing.

```sh
# One-command offline replay of frozen prediction vs silicon verification
node host/cli/predict-downstream.js replay \
  --prediction evidence/stm32f103/profile-a-downstream-prediction-20261205.json \
  --result evidence/stm32f103/profile-a-downstream-verification-20261205.json
```
