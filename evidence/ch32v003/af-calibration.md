# CH32V003 alternate-function and timing calibration

2026-12-20, RP2350A Blackpill serial `22FAAD0DBB8CB83E`, build
`runtime-gpio18`, persisted WCH Master and Ardulink policy with zero probe
output grants. The CH32V003 signature was `0x00310500`. The sixteen
fixture data lines were passively observed. PD1/GP16 and PD7/GP22 stayed
reserved for SWIO and NRST. The 4,072-byte RV32EC campaign image was
written and verified over Ardulink, SHA-256
`a766e0977e6c1210009bae0a7ecf97ed4db3fe87e6d6a719631dfd1c24257db9`.
Same-image replay used Cortex-emu `ca191fa` with LLVM 21.1.8.

## Pin routes and functional sweeps

The route denominator is 97 pin/selector entries from WCH reference
manual tables 7-8 through 7-14 plus MCO. The same pin can count once per
selector. Timer results cover PWM output and complementary output.
USART covers asynchronous TX. SPI covers master output SCK, MOSI and
hardware NSS. ADC external triggers and timer input routes have their
own entries. The reference manual resolves TIM2 partial-remap-1 CH3 to
PD2 and default/remap-2 CH4 to PD7.
[WCH CH32V003 reference manual](https://ch32-riscv-ug.github.io/CH32V003/datasheet_en/CH32V003RM.PDF#page=53)

| Group | Pin/selector entries | Observed on silicon | Model pad routing |
| --- | ---: | ---: | ---: |
| TIM1 | 36 | 25 | 28 PWM outputs |
| TIM2 | 20 | 14 | 16 PWM outputs |
| USART1 | 20 | 4 TX | 0 |
| SPI1 | 8 | 6 SCK/MOSI/NSS | 0 |
| I²C1 | 8 | 0 | 0 |
| ADC external trigger | 4 | 0 | 0 |
| MCO | 1 | 0 | 0 |

- The first timer sweep sometimes produced static windows after setting
  a timer's candidate pads to alternate output. The final firmware reset
  each timer before its slot and set only the documented output pads to
  alternate push-pull. The effect of those two changes was tested together.
- All 42 untriggered finite captures completed at a reported 1 MHz.
  Twenty contained a full pulse-marked frame. Across four fixed seeds
  there were 780 passing PWM observations, 80 matching UART TX slots,
  40 matching SPI transfers and 320 matching walking-one GPIO slots.
  Five timer outputs are blocked here: TIM1 CH3N on PD1 in remaps 0,
  1 and 2, and TIM2 CH4 on PD7 in remaps 0 and 2.
- A slot varied timer prescaler, ARR, PWM1/PWM2 and primary polarity.
  The predicted periods were scaled by 1.007 from the prior fixture
  clock comparison. The largest mean period residual was 0.196 µs and
  the largest mean high-width residual was 0.476 µs. Individual edges
  were quantized to 1 µs. The residuals describe repeated samples and
  have no independent absolute clock calibration. Timing for dead-time,
  center-aligned PWM, input capture and encoder modes remains open.
- SPI exercised all four CPOL/CPHA modes across the eight seed/remap
  combinations. UART frames used a seeded byte and baud divider with
  eight data bits, no parity and one stop bit. These are byte and route
  comparisons. UART control signals, synchronous modes, RX, SPI slave
  behavior and SPI MISO remain open.
- The same firmware passed 128 cases apiece for GPIO register latch
  readback, software EXTI delivery through PFIC, and incrementing
  SRAM-to-SRAM DMA at 8, 16 and 32 bits on both systems. DMA selected
  channels 1–7 and lengths 1–8 words or smaller units. DMA requests
  sourced by peripherals and externally driven EXTI need separate cases.
- Cortex-emu replay produced each timer waveform on the same pad and
  matched the sixteen-pin walking pattern for all four seeds. USART and
  SPI replay provide bytes through host FIFOs. Pin-level serial waveform
  replay remains open.

The persistent WASM regressions exercise 1,536 timer configurations
across four packages and eight timer/remap combinations, 512 ADC
single-conversion configurations, and 256 byte sequences per virtual
USART, SPI and I²C controller. The serial tests cover data and state
transitions. Pin-level timings, bus errors and external electrical
behavior remain separate. The fuzz streams are fixed and replayable.

## ADC regular conversions

The test sampled the internal reference under four ADC clock divisors
(2, 4, 8 and 16), all eight sample-time selectors, and both alignments.
All 128 silicon conversions completed with EOC cleared by the data read.
Silicon values were 373–374 and the model returned 372. The supply and
reference voltage were unmetered.

Cortex-emu now schedules regular conversion using the selected ADC
clock divisor and sample time plus 11 ADC clocks. Calibration writes
no longer cause an implicit conversion and power-down cancels pending
conversion. The former constant 14-HCLK event ignored both controls.
Replaying the original calibration/start sequence from the previous
campaign now gives 372 with EOC cleared after the read, versus 373 on
silicon. The earlier stale zero no longer appears in that sequence.
Measured trigger-to-polled-EOC intervals were 49–4,081 HCLK on silicon
and 37–4,042 in replay. The model was 12–39 HCLK earlier in the observed
windows. These intervals include software polling and trigger phase.
Injected conversion, continuous scan timing, external channels and OPA
need independent qualification.
[WCH reference manual, ADC configuration and sample selectors](https://ch32-riscv-ug.github.io/CH32V003/datasheet_en/CH32V003RM.PDF#page=70)

## CPU timing

Silicon reported RCC_CFGR0 reset value `0x20`, matching the reference
manual. Cortex-emu now uses the same reset divider. The timing firmware
then selected undivided HSI and counted HCLK with SysTick. Each kernel was
32-bit code with 128 iterations or operations and ran five times.
Timings below include the counter-read interval. All repeats matched.
The SRAM code was copied to an address preserving its word alignment.

| Placement | Empty | ADDI ×128 | Branch aligned | Branch halfword | LW loop aligned | LW loop halfword |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Flash 0 WS, silicon | 2 | 130 | 512 | 639 | 768 | 897 |
| Flash 0 WS, emulator | 1 | 129 | 384 | 384 | 512 | 512 |
| Flash 1 WS, silicon | 2 | 258 | 768 | 1022 | 1024 | 1278 |
| Flash 1 WS, emulator | 2 | 258 | 768 | 768 | 1024 | 1024 |
| SRAM, silicon | 2 | 130 | 512 | 639 | 768 | 1023 |
| SRAM, emulator | 1 | 129 | 384 | 384 | 512 | 512 |

The aligned flash 1-WS results agree in this image. Repositioning the
loop by two bytes exposed a timing gap at both flash wait settings and
in SRAM. These measurements do not identify a general instruction or
bus cost model. Core timing remains datasheet-estimated.

## Remaining peripheral configurations

| Block | Current evidence | Open configuration dimensions |
| --- | --- | --- |
| GPIOA, GPIOC, GPIOD | Latch and walk, timer PWM mux | Input bias, open-drain resolution, external contention, lock, other AFs |
| AFIO | Documented pin/selector inventory and output subsets above | Input remaps, oscillator conflicts, software debug pin remap |
| EXTI | Seeded software trigger | External edges, event-only wake, filters and multi-line contention |
| TIM1, TIM2 | All reachable PWM output remaps, offline complementary dead-time checks | External capture, ETR, break, encoder, center-aligned and slave modes |
| USART1 | TX on all remaps, virtual byte queues | RX, hardware flow control, synchronous clock and framing errors |
| SPI1 | Master SCK/MOSI/NSS, all CPOL/CPHA, virtual RX/TX | Slave mode, MISO, multibyte and 16-bit framing, error flags |
| I²C1 | Configuration readback, seeded virtual master transactions | Physical pull-ups and peer, address NACK, arbitration, remaps and slave mode |
| ADC1 | Internal reference sweep, model regular timing and alignment | External stimulus, scan/injected/DMA timing and trigger pins |
| DMA1 | Random channels, transfer sizes and 8/16/32-bit incrementing SRAM transfers | Peripheral requests, circular mode, priorities and concurrent masters |
| RCC | Reset divider and ADC prescalers used in this campaign | HSE/PLL startup, MCO and clock gating across peripherals |
| FLASH | Ardulink program/verify and flash fetch wait states at HSI | In-application erase/program timing, endurance and option bytes |
| EXTEN | Existing offline OPA control register checks | Calibrated OPA transfer, package routes and loading |
| PFIC, SysTick | EXTI vector delivery and HCLK counter timing | Interrupt latency, nested priority and clock source sweeps on silicon |
| PWR/AWU, IWDG, WWDG | Existing offline wake and watchdog checks | Live low-power modes, wakeup, reset causes and window timing |
| SDI_DM | Existing WCH debug coverage and attach after capture | Physical SWIO timing and full software reset/debugger detach recovery |

Raw builds and runner inputs are local under `build/ch32-af/`.
The probe firmware and saved policy were retained. Native SWIO
reattached after passive capture, GP16 returned to input, no fixture
pin retained a probe driver or observer, and GP24/GP25 were low.
