# Profile A bench, 2026-12-05

The integrator alone opened Master USB/SWD. Four local worktrees produced offline runner, experiment, programmer and replay changes before integration. No RP2350 firmware was installed. The connected `rp2350a-blackpill` probe (`06CA3118C2203560`, build `27daef79898597979a16d3a5`) used the existing Profile A harness and receiver checks. The STM32 reported ID `0x20036410`, UID `1f0037000831343039303142` (raw SWD bytes), 20 KiB SRAM and 128 KiB flash capacity; authenticity remains unverified. The observer SHA-256 was `9f6693551c9402a870e25bb608e7eb7c26ee9b3343057d23c924d1ed8dd75375`. `RCC_CR=0x3683`, `RCC_CFGR=0`, nominal undivided 8 MHz HSI; the requested SWD half-period was 2 us for characterization and SRAM runs, not a measured wire frequency.

Before any firmware change, the existing sweep captured 566 frames in 24.195 s (23.39 frames/s, 73,708 SWD transfers). The final post-flash sweep captured 566 in 24.237 s (23.35 frames/s, 73,772 transfers). Both exact-image replays produced 558 matches, eight VREFINT inconclusives and no divergence. Neither capture reported SWD recovery or read retry. Final Master communication passed, target was running with flash VTOR and a locked flash controller, and no RP2350 GPIO reported output ownership. No option bytes, mass erase, external power switching or new pin routes were used.

The [compact bench record](../evidence/stm32f103/profile-a-bench-20261205.json) hashes the raw reports kept under the ignored bench build directory. It links the [fixed DMA](../evidence/stm32f103/sram-dma-fixed-20261205.json), [held-out DMA](../evidence/stm32f103/sram-dma-held-out-20261205.json) and [TIM2](../evidence/stm32f103/sram-tim2-legal-20261205.json) fixtures and retains the replay summaries.

## SRAM Campaign

The verified link places vectors at `0x20000400`, code and literals below `0x20000d28`, DMA work at `0x20000d28–0x20001540`, results at `0x20003e00–0x20004000` and stack at `0x20004000–0x20005000`. This workspace overlaps the observer's reserved experiment and stack regions, so the runner halts only an idle, identified observer, backs up SRAM and core state, verifies upload and configuration by readback, and restores before acknowledging success. Agent code uses no GPIO or flash. SWD polls start after a 100 ms quiet interval; setup and recovery traffic is outside the agent's cycle measurements. This was one upload per batch, not a persistent agent across batches.

The two DMA seeds cover eight length/repetition boundary cases each (1–256 words, 1–2 repetitions), with `xorshift32-v1` payloads and an effective seed recorded for every case. The rotating seed `1584341630` was selected on the host and then held fixed in the target request. Every case separately observed forward completion, reverse completion, data checksums and guards. Both directions use 32-bit words, one channel and no deliberate contention. The target generates payloads and collects clocks; it does not yet generate arbitrary legal parameter tuples or the full pairwise matrix. TIM2 runs eight scheduled counter windows of 8–8,192 ticks, checking start, advancement, stop and stability.

DWT has one core-cycle resolution at the nominal HSI clock; the minimum measured instrumentation overhead was six cycles in each batch. DMA cycle totals bracket enabling the transfer through polled completion; they were identical for the two seeds at the same parameters (32–3,260 aggregate cycles in either direction). TIM2 totals bracket the start/stop operations; separate counter ticks reflect the dwell and poll overshoot, not exact delay. Repetition counts are in each row; raw per-repeat times were not collected, so per-repeat spread, outliers, independent clock uncertainty and absolute latency remain unmeasured. SRAM instruction timing is not flash execution timing.

Exact-agent replay on `f7fc91cb` and WASM `863ec19475af0a5cb85f6ad5a84bbe713c832c0c4a4e23ce0eb79279b5e60e00` initially returned `CLOCK_UNKNOWN`: reset `RCC_CR` read zero rather than the live `0x3683`. After restoring the observed clock snapshot as session input, the fixed and held-out DMA runs and the TIM2 run matched all 24 ordered rows functionally. First timing difference: DWT overhead six physical cycles versus three modeled. Singleton intervals in the report diagnose divergence; they are not calibrated tolerance windows. No model correction or pin change was made.

## SWD And Flash

The existing SWD path wrote and independently verified a 2,344-byte SRAM image across three successful batches: 879.26–879.35 ms write (about 2.60 KiB/s) and 174.81–178.38 ms read (about 12.83–13.10 KiB/s). Reads used batched SWD; writes used the existing per-word API. No faster block-write transport was tested.

Both flash trials forced the exact 6,956-byte observer to be rewritten over the same seven occupied pages. The preflight required matching installed bytes and an erased page tail; postflight independently verified every affected page and the lock bit. This is a controlled full rewrite, not a benchmark of dirty-page selection. There was one trial per mode.

| Mode | Total | Verified KiB/s | Preflight / programmer / independent verify | SWD OK / WAIT |
| --- | ---: | ---: | --- | --- |
| Fixed 2 ms program / 100 ms erase waits | 24.203 s | 0.281 | 0.541 / 23.129 / 0.533 s | 43,101 / 0 |
| Bounded `FLASH_SR` polling | 19.885 s | 0.342 | 0.541 / 18.809 / 0.534 s | 53,790 / 0 |
| Identical-image readback, no writes | 1.073 s | 6.328 | 0.539 / 0 / 0.534 s | 4,119 / 0 |

Polling improved total verified rewrite time by 1.22x. It observed seven erase phases (85 polls, 164 ms total) and 3,478 program phases (one poll each, 6,597 ms total). No SWD faults, parity errors or WAITs were recorded. The fixed path remains the default. The programmer checks busy and error flags with bounded waits; benchmark locks and verifies independently. Host/USB request timings were not isolated from SWD/controller activity, and no SRAM-resident flash algorithm or changed-page scheduler was validated. The no-write number measures comparison and verification, not programming throughput.

## Coverage And Gaps

| Block or route | Physical coverage and observable | Domain / limit and next experiment |
| --- | --- | --- |
| TIM1, TIM3, TIM4 | Existing PWM/update observations in fresh observer sweep | Target timer ticks and RP capture; preload, capture and I/O phase sweeps remain open. |
| TIM2 | Start/advance/stop/stability in SRAM plus existing PWM | DWT and counter ticks, nominal HSI; no calibrated frequency or cross-timer phase. |
| GPIO, AFIO, EXTI, NVIC | Leased bidirectional data routes and existing edge/port events | Digital state/order; simultaneous pending, priority, edge-to-IRQ and handler-output timing not newly qualified. Unrouted pads stay passive. |
| DMA1 | Existing width/priority/length copies; new same-channel paired word copies and guards | DWT-to-polled-completion; other channels, contention and IRQ priority remain open for SRAM. |
| USART1–3, SPI1–2 | Existing USART and SPI1 slave RX selection supported by harness | Digital data/status; unexercised instances, full duplex/error recovery, clock/divisor sweep require ownership and wiring review. |
| I2C1–2 | Existing static pull-up check only | No bit timing, transactions, error recovery or electrical claim. Use open-drain routing and independent edge measurement first. |
| ADC1/2 | Existing endpoint, sample-time and scan-related cases; eight VREFINT inconclusives | Digital result/status; no independent amplitude reference or new measured trigger-to-EOC distribution. |
| Timer → ADC → DMA; GPIO → EXTI | Existing observer combination and edge cases | No new IRQ end-to-end/latency claim. Use verified DWT and external PIO edge capture together. |
| RCC, FLASH, SRAM, core, DWT, SysTick, SWD | Live clock and identity checks, locked verified rewrite, SRAM restoration, cycle collection and existing CPU sweep | Nominal clock only; no absolute timing, retention, reset-stress or full memory coverage. |
| RTC, backup domain, PWR, CRC, IWDG, WWDG, USB FS, bxCAN, debug/JTAG/SWO | Not newly exercised | Safe reset/slow-clock experiments or dedicated wiring and transceivers needed. SWD only on this fixture; target provenance is not a die inventory. |
| RP2350 PIO capture and stream | Existing receiver leases and fresh sweep throughput | No new sustained-loss/overrun sweep or independent timing calibration. |

## Reproduce

From the repository root, build with `arm-none-eabi-gcc` and keep generated files in the ignored build directory. Run physical commands only on the identified Profile A bench with exclusive Master ownership.

```sh
bench=build/bench-20261205
serial=06CA3118C2203560
uid=1f0037000831343039303142
mkdir -p "$bench"
arm-none-eabi-gcc -std=c11 -mcpu=cortex-m3 -mthumb -Os -ffreestanding -fno-builtin -fno-unwind-tables -fno-asynchronous-unwind-tables -Wall -Wextra -Werror -pedantic -c targets/stm32f103c8/sram-agent/main.c -o "$bench/agent.o"
make -C targets/stm32f103c8/sram-agent AGENT_OBJECTS="$PWD/$bench/agent.o" OUT_DIR="$PWD/$bench/agent"
sha=1144dd748c2ab50bdbe0cda1785332bc5e056d1f6d83398ee9df42e43f276023
node host/cli/run-f103-sram-agent.js "$serial" "$uid" "$bench/agent" "$sha" 0x6d2b79f5 "$bench/dma-fixed-new.json"
node host/cli/run-f103-sram-agent.js "$serial" "$uid" "$bench/agent" "$sha" 1584341630 "$bench/dma-held-out-new.json"
node host/cli/run-f103-sram-agent.js "$serial" "$uid" "$bench/agent" "$sha" 0 "$bench/tim2-new.json" tim2
node host/cli/replay-f103-sram-agent.js evidence/stm32f103/sram-dma-held-out-20261205.json "$bench/agent/agent.bin"
node host/cli/cortex-probe.js characterize --serial "$serial" --suite all --evidence "$bench/profile-a-new.json"
node host/cli/replay-characterization.js "$bench/profile-a-new.json" build-tests/probe_pinout_observer_tests --differential "$bench/profile-a-new-replay.json"
```

Use `--differential` for the full capture; `--verify-all` intentionally rejects its eight inconclusive VREFINT rows. For the flash comparison, use [the observer tool](../host/cli/flash-observer.js) with `--serial "$serial" --wicro-root ../wicro --confirm-write --expected-uid 0037001f3034310842313039 --benchmark-output NEW_JSON`. Select the fixed path by leaving `CORTEX_PROBE_STM32_FLASH_POLL` unset, or the polling path by setting it to `1`; `--skip-identical` never rewrites. Verify the exact recovered observer and passive pin state after any trial.