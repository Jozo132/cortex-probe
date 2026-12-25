# RP2350A ARM Cortex-M33 & RISC-V Hazard3 Dual-Core Calibration Record

## Bench setup

- **Probe**: `rp2350a-blackpill` (`blackpill-connected`, serial `CF6088FCDF03D1A3`), fixture policy `host/targets/rp2350-target-gpio.json` (`protocol: "arm"`, `dataPin: 16`, `clockPin: 17`, `outputs: 0`, `pinout: "rp2350a-qfn60-gpio"`).
- **Target**: RP2350A Rev A2 (`SYSINFO.CHIP_ID = 0x20004927`, `DPIDR = 0x4c013477`).
- **Debug Access Ports (ADIv6 DPv3)**:
  - `0x2000` (`APIDR = 0x34770008`): Cortex-M33 Core 0 AHB5-AP (`CPUID = 0x411fd210`)
  - `0x4000` (`APIDR = 0x34770008`): Cortex-M33 Core 1 AHB5-AP (`CPUID = 0x411fd210`)
  - `0xa000` (`APIDR = 0x24770006`): APB-AP for RISC-V Debug Module (`sbcs = 0x20000407`, System Bus Access + Hart 0/1 progbuf; Hazard3 `misa = 0x40901105`, `marchid = 0x1b`, `mimpid = 0x86fc4e3f`)
- **Architecture switching**: Runtime `OTP.ARCHSEL` (`0x40120158`) + `PSM.WDSEL = PROC_COLD|PROC0|PROC1` (`0x01c00000`) + `WATCHDOG.CTRL.TRIGGER` (`0x80000000`), with RISC-V DM `setresethaltreq` to halt both Hazard3 harts prior to Bootrom auto-arch selection, and clean restoration to ARM dual-core (`ARCHSEL = 0x0`).
- **Clock**: 12.000 MHz XOSC (`CLK_REF = XOSC`, `CLK_SYS = CLK_REF`, `CLK_PERI = clk_sys`, `CLK_HSTX = clk_sys`, `CLK_ADC = XOSC`).

## ARM Cortex-M33 Dual-Core Qualification (186 observations, 3 cal + 3 held-out seeds)

Fixture: `tools/cortex-emu/tests/hardware/rp2350a-timing-qualification.json` (source: `rp2350a_timing_qual.c`, `arm-none-eabi-gcc 13.2.1 -mcpu=cortex-m33 -mthumb -mfpu=fpv5-sp-d16 -mfloat-abi=hard -O2`).

| Category | Silicon observation (seed `0x11112222`) | Notes |
| --- | --- | --- |
| CPU ALU / MUL / UDIV | 8x `ADDS`: 13 cyc; 8x `MULS`: 19 cyc; 8x `UDIV`: 83 cyc | 1 cyc/ALU, ~10 cyc/UDIV |
| Branches & Calls | 8x taken `BEQ`: 24 cyc; 8x not-taken `BEQ`: 9 cyc; 8x `BL+BX LR`: 46 cyc | +1 cyc taken branch penalty |
| DSP & FPv5-SP-D16 | 8x DSP (`SADD16/QADD/SSAT/USAD8/MLA`): 19 cyc (`0x255024b`); 8x `VADD/VMUL/VFMA`: 21 cyc (`0x427dc000`); 4x `VDIV`+4x `VSQRT`: 109 cyc | Exact IEEE-754 & DSP bit agreement |
| Memory & Bus | 8x SRAM `LDR`: 13 cyc; 8x `STR`: 15 cyc; 8x SIO: 12 cyc; 8x APB (`TIMER0 TIMELR`): 28 cyc | 0-WS SRAM/SIO, +2 WS APB |
| NVIC & Exceptions | Single `NVIC_STIR`: 40 cyc; tail-chained IRQ0->IRQ1: 62 cyc; nested IRQ0->IRQ1: 97 cyc; FP-active `EXC_RETURN`: 77 cyc | Hardware tail-chaining saves ~18 cyc; FP stacking +36 cyc |
| M33 Protection | `MSPLIM` readback `0x20020000`; PMSAv8 MPU RO write -> `MemManage` fired (`0x10001`), protected word intact; TrustZone `SAU_TYPE = 8`, `TT` Secure (`0x4c0000`) vs NS (`0x3e0000`), `MSP_NS = 0x20020fc0`, `BLXNS` -> `ns_add_42(100) = 142` -> `FNC_RETURN` | Replayed identically in Cortex-emu |
| Multicore (Core 0 + Core 1) | `SIO.CPUID` 0/1 & SIO FIFO XOR: PASS; Doorbell 0 IRQ26 on Core 1: PASS; Spinlock 7: 400/400; SRAM solo 310 vs contention 343 cyc (+10.6%) | Full dual-core replay in Cortex-emu |
| DMA, PLLs, AFs & Peripherals | 256 B SRAM DMA: 127 cyc; `PLL_SYS` 150 MHz & `PLL_USB` 48 MHz lock (`0x3`); all 12/12 AF routes (`0xfff`); all 12/12 peripheral groups (`0xfff`): SHA256, TRNG, UART0/1, SPI0/1, I2C0/1, PWM, ADC, HSTX, PIO0–2, TIMER0/1, WDG+USB, SIO INTERP0 | 100% pass on silicon & Cortex-emu |

## RISC-V Hazard3 Dual-Core Qualification (192 observations, 3 cal + 3 held-out seeds)

Fixture: `tools/cortex-emu/tests/hardware/rp2350-rv-timing-qualification.json` (source: `rp2350_rv_timing_qual.c`, `clang --target=riscv32-unknown-elf -march=rv32imac_zicsr_zifencei_zba_zbb_zbs_zbkb_zcb_zcmp -mabi=ilp32 -O2`).

| Category | Silicon observation (seed `0x11112222`) | Notes |
| --- | --- | --- |
| Identity & CSRs | `CHIP_ID = 0x20004927`, `misa = 0x40901105`, `marchid = 0x1b`, `mimpid = 0x86fc4e3f` | 0-delta match in Cortex-emu |
| RV32I + M | 8x `add`: 9 cyc; 8x `mul`: 9 cyc; 8x `divu`: 153 cyc (all 6 seeds = constant 19 cyc/divu) | 0-cycle match in Cortex-emu |
| Branches & Calls | 8x taken `beq`: 26 cyc; 8x not-taken `bne`: 9 cyc; 8x `jal+ret`: 42 cyc | +2 cyc taken branch penalty (3-stage pipeline) |
| Bitmanip, Zcb, Atomics | 10x `Zba/Zbb/Zbs/Zbkb`: 13 cyc (`0x8d22239c`); 6x `Zcb`: 11 cyc (`0x8e41d876`); `A`-ext `AMOADD/AMOXOR/LR.W/SC.W`: 20 cyc (`0xf0a531`) | Exact bit & timing agreement |
| Memory & Bus | 8x SRAM `lw`: 10 cyc; 8x `sw`: 11 cyc; 8x SIO: 10 cyc; 8x APB (`TIMER0 TIMELR`): 27 cyc | 0-WS SRAM/SIO, +2 WS APB |
| Traps & Interrupts | `RISCV_SOFTIRQ` (MSIP): 85 cyc; `MTIME/MTIMECMP` (MTIP): 97 cyc; `Xh3irq` (`MEIEA`/`MEIFA`): 71 cyc; `ecall`: 68 cyc; summary `0x01010101` | All 4 trap sources verified |
| Multicore (Hart 0 + Hart 1) | `mhartid=1`/`CPUID=1` & SIO FIFO XOR: PASS; Cross-hart `MSIP`: PASS; Spinlock 7: 400/400; Dual-core `AMOADD.W`: 400/400; SRAM solo 310 vs contention 337 cyc (+8.7%) | Full dual-core replay in Cortex-emu |
| DMA & Peripherals | 256 B SRAM DMA: 120 cyc; All 12/12 peripheral groups (`0xfff`) | 100% pass on silicon & Cortex-emu |

## Extended Silicon Calibration (150 MHz `PLL_SYS`, XIP, RCP, Heterogeneous Dual-Core, Wire Timing & `cortex-probe` Firmware)

Recorded in `evidence/rp2350/firmware-wcet-rta-calibration.json` and enforced offline in `host/tests/rp2350-firmware-wcet-rta.test.js`:

- **XIP QSPI Flash (cached vs uncached)**:
  - 12 MHz XOSC: 8× cached XIP = `11` cyc (0-WS), 8× uncached (`0x14000000`) = `289` cyc (~36 cyc/word), 8× SRAM = `12` cyc.
  - 150 MHz `PLL_SYS` (QMI `clkdiv=2`): 8× cached XIP = `11` cyc (0-WS), 8× uncached (`0x14000000`) = `203` cyc (**25 cyc/word** `cacheMissPenalty` in `tools/cortex-emu/scripts/wcet.cjs`), 8× SRAM = `12` cyc.
- **ARMv8-M Redundancy Coprocessor (RCP / CP7)**: Enabled via `CPACR |= (3 << 14)`; `rcp_salt_core0_nodelay` = `3` cyc, `rcp_canary_get_nodelay(0x12)` = `3` cyc (deterministic canary `0x26b66a00` across repeated reads), `rcp_canary_get(0x12)` (random delay) = `20` cyc.
- **Heterogeneous Dual-Core (`ARCHSEL = 0x2`)**: Core 0 running ARM Cortex-M33 (`CPUID = 0x411fd210`, `ARCHSEL_STATUS = 0x2`) simultaneously with Core 1 running RISC-V Hazard3 halted via RISC-V DM APB-AP `0xa000` (`dmstatus = 0x4c03a2`, `allhalted = true`), cleanly restored to `ARCHSEL_STATUS = 0x0`.
- **PIO/DMA Hardware-Timestamped Wire Timing**: Captured via `cortex-probe capture --mask 0x4040` at `1.0 MHz` (`1.0 µs` resolution, `150 MHz` clock, `divisor256 = 19200`, `256` samples, `overflow = false`): target GPIO6 PWM3A 120 kHz measured `8–9 µs` period (`120.0 kHz` mean within ±1 µs quantization), target GPIO21 `GPOUT0` measured `54 µs` half-period with `0`-tick jitter.
- **Target `cortex-probe` Firmware & All 16 HIL Modules @ 150 MHz `PLL_SYS`**:
  - Core 0 hot-path functions (`probe_crc32`, `probe_encode`, `probe_receive`, `probe_dispatch`, `probe_capture_service`) placed in 0-WS SRAM via `PROBE_TIME_CRITICAL` (`__not_in_flash_func`), eliminating XIP cache-miss jitter.
  - Default `cortex-probe` core firmware (without any module) measured via `DWT_CYCCNT` on target RP2350A: `CMD_INFO = 136`, `CMD_CAPABILITIES = 6828`, `CMD_ECHO(64B) = 144`, `CMD_AUTHORIZE = 152`, `CMD_KEEPALIVE = 170`, `CMD_RELEASE = 4919`, `probe_encode(64B) = 2485`, `probe_receive(64B) = 5691`, `probe_crc32(256B) = 3656` cycles.
  - All 16 HIL modules (`axis`, `controller`, `counter`, `digital`, `edges`, `encoder`, `heater`, `mirror`, `motor`, `pwm`, `registers`, `regulator`, `spi`, `stepper`, `thermal`, `uart`) executed natively on target RP2350A at 150 MHz (`maxStepCycles` from `35` cyc for `uart` to `11481` cyc for `mirror`).
- **Simultaneous Dual-Core 150 MHz Stress Verification (Core 0 Protocol + Core 1 HIL & Shared-SRAM Contention)**:
  - **Core 0 + Core 1 `motor`** (`1,000` Core 0 iters, `19,297` Core 1 iters, `1,000` handshakes): Core 0 max `receive = 6370`, `dispatch = 7645`, `encode = 2707`, `crc32 = 3927`, `full_cycle = 23410` cyc (`156.1 µs` vs `865.7 µs` RTA bound); Core 1 `motor` max = `595` cyc (`3.97 µs` vs `8.60 µs` WCET).
  - **Core 0 + Core 1 `mirror`** (`1,000` Core 0 iters, `1,458` Core 1 iters, `1,000` handshakes): Core 1 `mirror` max = `12709` cyc (`84.7 µs`, `+10.7%` peak over solo `11481` cyc, matching the silicon-calibrated `+10.6%` dual-core SRAM contention envelope; vs `698.0 µs` WCET).
  - **Live 2 kHz (`500 µs`) & 5 kHz (`200 µs`) Periodic Zero-Jitter Dual-Core Stress**:
    - `2 kHz` (`1,000` ticks + `5,769` Core 1 `mirror` iters): `0 / 1,000` deadline misses, `10` cyc (`66.7 ns`) max release jitter, `148.31 µs` max full-cycle response.
    - `5 kHz` (`2,500` ticks + `5,928` Core 1 `mirror` iters + `2,500` handshakes after adding 256-entry SRAM CRC32 table, zero-copy COBS `probe_encode()`, and SRAM `probe_get/put` + `session.c` helpers): **`0 / 2,500` deadline misses**, **`10` cyc (`66.7 ns`)** max release jitter, **`17,999` cyc (`119.99 µs`)** max full-cycle response vs **`159.27 µs` (`79.63%` of `200 µs`)** analytical WCET/RTA bound (`receive=5436`, `dispatch=7648`, `encode=1916`, `crc32(76B)=811`, Core 1 `mirror=13018` cyc; zero underestimations).

## WCET & RTA Calibration

Both `rp2350a` (Cortex-M33) and `rp2350-rv` (Hazard3) in `tools/cortex-emu/scripts/wcet.cjs` are `silicon-calibrated` with their measured SRAM/APB wait states, XIP QSPI cache-miss penalty (`25` cyc/word at 150 MHz), branch/call penalties, interrupt entry/exit latencies, and dual-core SRAM bus contention envelopes (`0.11` ARM / `0.09` Hazard3). `host/tests/rp2350-firmware-wcet-rta.test.js` verifies zero WCET underestimation (`wcetCycles >= siliconCycles`) and fixed-priority RTA schedulability for both default `cortex-probe` firmware (without any module) and with all 16 HIL modules included.

## Restoration & Cleanup

- Target restored to default ARM dual-core mode (`OTP.ARCHSEL = 0x0`, `CPUID = 0x411fd210` on Core 0 & Core 1).
- Probe fixture remains `rp2350-target-gpio.json` with `outputs: 0` (passive capture pins) and SWD lease cleanly released.
