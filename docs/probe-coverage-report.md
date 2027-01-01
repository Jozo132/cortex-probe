# Probe qualification report

Generated from the pinned emulator inventory and [probe evidence records](../evidence/probe-qualification.json).
Each observation applies to its listed target, fixture, interface and build. Suite links document offline coverage.

## Native debug protocols

Observed means the recorded operation succeeded. Limited means a subset was observed. Failed records an unsuccessful operation. Blocked means a prerequisite was missing. Inconclusive means the observation could not settle the outcome. Open means evidence has yet to be recorded. N/E means the listed workflow does not expose that operation.
Requested clock rates and host latency belong in functional results. Electrical timing requires an independent capture.

| Path and target | Attach and identify | Protocol transfers or TAP scans | Halt, resume and step | Core registers | Target memory | Breakpoints and watchpoints | Program and verify | Target reset | Release and reconnect | Electrical timing |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| [Beken BL2028N · Beken UART downloader via Master and Tunnel CDC](#beken-rom-cuco-z6-n) | Observed | Observed | N/E | N/E | Limited | N/E | Limited | Observed | Limited | Open |
| [Beken BL2028N · JTAG via Master and CMSIS-DAP with OpenOCD](#routed-arm9-jtag-cuco-z6-n) | Observed | Observed | Observed | Limited | Limited | Limited | N/E | Open | Observed | Inconclusive |
| [N76E003AT20 · Nuvoton ICP via Master CDC](#master-nuvoton-icp-n76e003at20) | Observed | Observed | N/E | N/E | Limited | N/E | Observed | Inconclusive | Observed | Open |
| [N76E003AT20 · Nuvoton ICP via Master CDC](#master-nuvoton-icp-n76e003at20-expanded) | Observed | Observed | N/E | N/E | Open | N/E | Limited | Observed | Observed | Open |
| [N76E003AT20 · Nuvoton ICP via Master CDC](#master-nuvoton-icp-n76e003at20-calibration) | Observed | Open | N/E | N/E | Open | N/E | Observed | Observed | Observed | Open |
| [N76E003AT20 · Nuvoton ICP via Master CDC](#master-nuvoton-icp-n76e003at20-seeded) | Observed | Open | N/E | N/E | Open | N/E | Observed | Observed | Observed | Open |
| [N76E003AT20 · Nuvoton ICP via Master CDC](#master-nuvoton-icp-n76e003at20-p05) | Observed | Open | N/E | N/E | Open | N/E | Observed | Observed | Observed | Open |
| [N76E003AT20 · Nuvoton ICP via Master CDC](#master-nuvoton-icp-n76e003at20-peripherals) | Observed | Open | N/E | N/E | Open | N/E | Observed | Observed | Observed | Open |
| [N76E003AT20 · Nuvoton ICP via Master CDC](#master-nuvoton-icp-n76e003at20-response) | Observed | Open | N/E | N/E | Open | N/E | Observed | Observed | Observed | Open |
| [N76E003AT20 · Native Nuvoton OCD via Master CDC](#master-nuvoton-ocd-n76e003at20-expanded) | Observed | Observed | Observed | Observed | Limited | N/E | N/E | Open | Observed | Limited |
| [STM32F103C8 · Arm SWD via Master CDC and host SWD memory/programmer](#master-swd-profile-a-f103) | Observed | Observed | Limited | Limited | Observed | N/E | Limited | Limited | Observed | Observed |
| [MM32F0010 · Arm SWD via Master CDC and host SWD memory/programmer](#master-swd-isolated-mm32) | Observed | Limited | Limited | Open | Observed | N/E | Limited | Limited | Open | Open |
| [RP2350A · Arm SWD via Master CDC and host SWD memory/programmer](#master-swd-rp2350a-arm-riscv) | Observed | Observed | Observed | Observed | Observed | N/E | Open | Observed | Observed | Observed |
| [RP2350 (Hazard3) · Arm SWD via Master CDC and host SWD memory/programmer](#master-swd-rp2350-rv-hazard3) | Observed | Observed | Observed | Observed | Observed | N/E | Open | Observed | Observed | Open |
| [Nordic nRF52840 (QIAA) · Arm SWD via Master CDC and host SWD memory/programmer](#master-swd-blackpill-nrf52840) | Observed | Observed | Observed | Observed | Observed | N/E | Observed | Open | Observed | Observed |
| [WinnerMicro W600 (W600-PICO) · Arm SWD via Master CDC and host SWD memory/programmer](#master-swd-blackpill-w600) | Observed | Observed | Observed | Observed | Observed | N/E | Observed | Open | Observed | Observed |
| [STM32F103C8 · Arm SWD via CMSIS-DAP v2 with OpenOCD and GDB](#dap-swd-profile-a-f103) | Observed | Observed | Observed | Observed | Observed | Observed | Limited | Limited | Observed | Open |
| [STM32F103C8 · JTAG via Master CDC raw TAP scans](#master-jtag-profile-a2-f103) | Limited | Limited | N/E | N/E | N/E | N/E | N/E | N/E | Observed | Open |
| [STM32F103C8 · JTAG via Explicit CMSIS-DAP JTAG sequence commands](#dap-jtag-profile-a2-f103) | Limited | Limited | N/E | N/E | N/E | N/E | N/E | N/E | Observed | Open |
| [WCH CH32V003 · WCH SWIO (SDI) via Master CDC raw debug-module registers](#master-swio-gp16-ch32v003) | Observed | Observed | Limited | Limited | Open | N/E | N/E | N/E | Observed | Open |
| [WCH CH32V003 · WCH SWIO (SDI) via Master CDC with first-party flash and GDB](#first-party-gdb-swio-gp16-ch32v003) | Observed | Observed | Observed | Limited | Limited | N/E | Observed | Observed | Observed | Open |
| [STM32F103C8 · Arm SWD via Master CDC with first-party flash and GDB](#first-party-gdb-swd-profile-a2-f103) | Observed | Observed | Observed | Limited | Observed | N/E | Limited | Observed | Observed | Open |
| [WCH CH32V003 · WCH SWIO (SDI) via Ardulink CDC with minichlink and GDB](#ardulink-swio-gp16-ch32v003) | Observed | Observed | Limited | Limited | Limited | Open | Limited | Limited | Observed | Open |

### Beken UART downloader via Master and Tunnel CDC

Packet framing, CRC and address rejection, passive input sampling and interrupted sweep cleanup [host/tests/beken.test.js](../host/tests/beken.test.js) · [tests/test_core.c](../tests/test_core.c)

<a id="beken-rom-cuco-z6-n"></a>
#### Beken BL2028N · CUCO-Z6-N V1.0, GP9 TX, GP10 RX, GP7 CEN, isolated 3.3 V

2026-12-28 · Build `uart-sample and jtag-route` · [Bench record](../evidence/bl2028n/qualification.md#uart-downloader)

- **Attach and identify** · Observed. Chip ID 0x7231c and JEDEC c84016
- **Protocol transfers or TAP scans** · Observed. 17 GPIO pull sequences and mode restoration
- **Target memory** · Limited. 174/174 downloader register comparisons after mux correction. All 1024 flash pages passed device CRC, three previously compared independently
- **Program and verify** · Limited. Read only. No erase, write or restore test
- **Target reset** · Observed. CEN reset into downloader and restart into the OEM application
- **Release and reconnect** · Limited. Restored input-only fixture following the read and sweep

### JTAG via Master and CMSIS-DAP with OpenOCD

Routed fixture validation, JTAG sequence ownership and fixture encoding [tests/test_core.c](../tests/test_core.c) · [tests/test_swd_gpio.c](../tests/test_swd_gpio.c) · [host/tests/beken.test.js](../host/tests/beken.test.js)

<a id="routed-arm9-jtag-cuco-z6-n"></a>
#### Beken BL2028N · CUCO-Z6-N V1.0, GP8 TMS, GP3 TCK, GP0 TDI, GP6 TDO

2026-12-28 · Build `jtag-route` · [Bench record](../evidence/bl2028n/qualification.md#jtag)

- **Attach and identify** · Observed. TAP 0x15968001 and EmbeddedICE v6
- **Protocol transfers or TAP scans** · Observed. Reset DR, IR capture and one-bit BYPASS delay at three nominal clocks
- **Halt, resume and step** · Observed. Halt, step and resume through OpenOCD arm966e
- **Core registers** · Limited. PC, CPSR, R0, SP and LR. Generic MRC unsupported
- **Target memory** · Limited. Mapped flash, instruction RAM, selected MMIO and 18 halted-core DMA copies
- **Breakpoints and watchpoints** · Limited. One hardware instruction breakpoint hit and removed
- **Release and reconnect** · Observed. Four passive pins after Master release. OEM activity after OpenOCD resume
- **Electrical timing** · Inconclusive. Nominal clock requests only

### Nuvoton ICP via Master CDC

Fixture validation, attach failure release, adapter selection, flash region and page handling [tests/test_core.c](../tests/test_core.c) · [host/tests/native-debug.test.js](../host/tests/native-debug.test.js)

<a id="master-nuvoton-icp-n76e003at20"></a>
#### N76E003AT20 · 3.3 V TSSOP20 fixture with 200 Ω series resistors on GP15–17

2026-12-21 · Build `n76e003-icp-bench` · [Bench record](../evidence/n76e003/native-icp.md)

- **Attach and identify** · Observed. DID 0x3650 and CID 0xda
- **Protocol transfers or TAP scans** · Observed. ICP commands, CONFIG read and flash transfers
- **Target memory** · Limited. Independent readback across the 18 KiB flash array and five CONFIG bytes
- **Program and verify** · Observed. Whole-chip erase, CONFIG write and full APROM and LDROM readback
- **Target reset** · Inconclusive. RST released and ICP reattached. The application execution signature was not observed
- **Release and reconnect** · Observed. All three pins returned passive after release, STOP, lease expiry and Master disconnect

<a id="master-nuvoton-icp-n76e003at20-expanded"></a>
#### N76E003AT20 · Expanded AT20 GPIO fixture with GP2 and GP17 sharing P0.2

2026-12-22 · Build `n76e003-gpio-exit` · [Bench record](../evidence/n76e003/native-icp.md#full-gpio-output-walk-2026-12-22)

- **Attach and identify** · Observed. DID 0x3650 and CID 0xda with the expanded harness
- **Protocol transfers or TAP scans** · Observed. Programming, CONFIG inspection and verified readback of walking-one application
- **Program and verify** · Limited. Two APROM pages verified in this fixture
- **Target reset** · Observed. Separate RST pulse restarted a live sequence. The revised ICP exit also started all 16 GPIO output signatures without a cold boot
- **Release and reconnect** · Observed. All probe pins passive and the full GPIO sequence running after release, STOP, 500 ms expiry and Master disconnect

<a id="master-nuvoton-icp-n76e003at20-calibration"></a>
#### N76E003AT20 · Expanded AT20 GPIO fixture with GP2 and GP17 sharing P0.2

2026-12-23 · Build `n76e003-gpio-exit` · [Bench record](../evidence/n76e003/timing-calibration.md)

- **Attach and identify** · Observed. DID 0x3650 and CID 0xda with the expanded harness
- **Program and verify** · Observed. Both calibration images verified, with independent readback of the final 10387-byte image
- **Target reset** · Observed. Calibration workloads executed after exit from ICP
- **Release and reconnect** · Observed. The saved fixture compared equal and all ten checked pins were passive after final release

<a id="master-nuvoton-icp-n76e003at20-seeded"></a>
#### N76E003AT20 · Expanded AT20 GPIO fixture with GP2 and GP17 sharing P0.2

2026-12-23 · Build `n76e003-gpio-exit` · [Bench record](../evidence/n76e003/seeded-peripherals.md)

- **Attach and identify** · Observed. The DID and CONFIG matched the unlocked N76E003AT20 fixture on entry
- **Program and verify** · Observed. Each seeded APROM image was independently read back before executing the batch
- **Target reset** · Observed. Every seeded workload produced its completion marker after ICP exit
- **Release and reconnect** · Observed. The saved fixture compared equal after every programming, capture and OCD session

<a id="master-nuvoton-icp-n76e003at20-p05"></a>
#### N76E003AT20 · Expanded AT20 GPIO fixture with GP2 on P0.5 and GP17 on ICPCK

2026-12-23 · Build `n76e003-gpio-exit` · [Bench record](../evidence/n76e003/port05-seeded.md)

- **Attach and identify** · Observed. Verified DID 0x3650 and CONFIG after saving the P0.5 pinout
- **Program and verify** · Observed. Read back the counter, capture and PWM2 workloads before running both seeds
- **Target reset** · Observed. Observed GP2 transitions and read the seeded completion records after ICP exit
- **Release and reconnect** · Observed. GP2 returned passive after capture and OCD release. The fixture retained zero authorized outputs

<a id="master-nuvoton-icp-n76e003at20-peripherals"></a>
#### N76E003AT20 · AT20 GPIO fixture with GP2 on P0.5 and passive GP0–14

2026-12-24 · Build `n76e003-gpio-exit` · [Bench record](../evidence/n76e003/peripheral-calibration.md)

- **Attach and identify** · Observed. DID 0x3650, CID 0xda and CONFIG ef fe ff ff ff agreed with the 17 KiB APROM fixture
- **Program and verify** · Observed. Verified APROM images and restored the full 18 KiB flash hash after testing, including scratch page IAP
- **Target reset** · Observed. Observed passive pin activity and checked seeded XDATA completion after ICP exit
- **Release and reconnect** · Observed. Checked zero output authorization and no retained pin driver after full readback and close

<a id="master-nuvoton-icp-n76e003at20-response"></a>
#### N76E003AT20 · AT20 GPIO fixture with GP2 on P0.5 and passive GP0–14

2026-12-25 · Build `n76e003-gpio-exit` · [Bench record](../evidence/n76e003/response-calibration.md)

- **Attach and identify** · Observed. DID 0x3650, CID 0xda and CONFIG ef fe ff ff ff matched the unlocked AT20 fixture
- **Program and verify** · Observed. Verified follow-up Timer 3, PWM, ADC, concurrent and through-RETI APROM images by ICP readback
- **Target reset** · Observed. Observed passive reference pulses and seeded XDATA completion markers across 47 follow-up runs
- **Release and reconnect** · Observed. Verified zero authorized outputs and all 18 probe GPIOs passive after final close

### Native Nuvoton OCD via Master CDC

Fixture selection, command validation, session handling and SDK register and RAM transfers [tests/test_core.c](../tests/test_core.c) · [host/tests/native-debug.test.js](../host/tests/native-debug.test.js)

<a id="master-nuvoton-ocd-n76e003at20-expanded"></a>
#### N76E003AT20 · Expanded AT20 GPIO fixture with GP2 and GP17 sharing P0.2

2026-12-23 · Build `n76e003-gpio-exit` · [Bench record](../docs/n76e003-ocd.md#native-rp2350-run-control)

- **Attach and identify** · Observed. Read DID and CONFIG through ICP and halted at a valid PC with the Nu-Link disconnected
- **Protocol transfers or TAP scans** · Observed. Native RP2350 instruction injection, register and RAM transfers
- **Halt, resume and step** · Observed. Halt, resume, stopped PC and repeated single-step
- **Core registers** · Observed. Read all 15 registers and wrote the 14 byte registers, including R0–R7 in all four banks
- **Target memory** · Limited. Verified reversible DATA, IDATA and XDATA writes across range boundaries
- **Release and reconnect** · Observed. Close, watchdog expiry and STOP released debug pins and allowed ICP reconnection
- **Electrical timing** · Limited. Passive capture on the shared clock net measured about 1.65 µs for ordinary OCD clock periods

### Arm SWD via Master CDC and host SWD memory/programmer

Mocked DP/AP transfers, retry and lease checks, host memory writes and programmer [tests/test_swd_gpio.c](../tests/test_swd_gpio.c) · [host/tests/swd-write32-block.test.js](../host/tests/swd-write32-block.test.js) · [host/tests/stm32-programmer.test.js](../host/tests/stm32-programmer.test.js)

<a id="master-swd-profile-a-f103"></a>
#### STM32F103C8 · Profile A / A2, 470 Ω series harness

2026-12-25 · Build `96f4bcb047e1ecc9f31f3262` · [Bench record](../evidence/stm32f103/profile-a2-native-debug-stress.md)

- **Attach and identify** · Observed. DP and MCU identity (CPUID 0x411fc231, DBGMCU_IDCODE 0x20036410)
- **Protocol transfers or TAP scans** · Observed. Observer sweep and posted SRAM reads
- **Halt, resume and step** · Limited. Halt and resume during SRAM agent operation
- **Core registers** · Limited. Registers used by the SRAM agent
- **Target memory** · Observed. SRAM write/readback and 6-seed (204-observation) DWT timing qualification
- **Program and verify** · Limited. Verified STM32F103 flash rewrite
- **Target reset** · Limited. AIRCR software reset with vector catch
- **Release and reconnect** · Observed. Running observer and all probe pins passive
- **Electrical timing** · Observed. PIO/DMA hardware-timestamped capture at 1.0, 4.0, and 10.0 MHz (0.1 us resolution, 0 overflow): 8 MHz HSE TIM2_CH1 PA0/GP0 50 kHz (20.000 us period, 10.000 us high, 0-tick jitter), TIM3_CH4 PB1/GP11 25 kHz (40.000 us period, 10.000 us high, 0-tick jitter), and quiet PA10/GP10 (0 edges)

<a id="master-swd-isolated-mm32"></a>
#### MM32F0010 · MM32F0010A1T isolated 3.3 V harness

2026-12-14 · [Bench record](../docs/mm32-sweep.md)

- **Attach and identify** · Observed. Detected and attached across the SRAM sweep
- **Protocol transfers or TAP scans** · Limited. DP/AP operations used to upload and read SRAM cases
- **Halt, resume and step** · Limited. Halted for upload and ran the SRAM cases
- **Target memory** · Observed. SRAM workload placement and result mailbox readback
- **Program and verify** · Limited. Scratch-page program and erase observed
- **Target reset** · Limited. SWD recovery from software lockup

<a id="master-swd-rp2350a-arm-riscv"></a>
#### RP2350A · RP2350A Rev A2 target, ADIv6 SWD v2 on GP16/GP17, passive 16-pad GPIO map

2026-12-25 · Build `runtime-ci` · [Bench record](../evidence/rp2350/arm-riscv-multicore-calibration.md)

- **Attach and identify** · Observed. ADIv6 DPv3 DPIDR 0x4c013477; Core 0/1 AHB5-AP 0x34770008 (CPUID 0x411fd210)
- **Protocol transfers or TAP scans** · Observed. SWD v2 Dormant-to-SWD line selection and AHB5-AP block transfers
- **Halt, resume and step** · Observed. Dual-core halt/resume on ARM Core 0+1 (DHCSR/DCRSR)
- **Core registers** · Observed. ARM Core 0/1 SP/PC/xPSR/CONTROL, MSPLIM, MSP_NS, SAU, and PMSAv8 MPU
- **Target memory** · Observed. Verified SRAM/XIP QSPI (12/150 MHz) and 186 calibration/held-out ARM observations plus TrustZone/RCP/PLL/AF and cortex-probe + 16-module 150 MHz silicon benchmarks
- **Target reset** · Observed. Core 0 VC_CORERESET+SYSRESETREQ, Core 1 PSM.FRCE_OFF, and heterogeneous ARCHSEL=0x2 (Core 0 ARM + Core 1 Hazard3)
- **Release and reconnect** · Observed. Verified passive probe pins (outputs: 0) and released SWD lease
- **Electrical timing** · Observed. PIO/DMA hardware-timestamped capture at 1.0 MHz (1.0 us resolution, 0 overflow): target PWM3A 120 kHz (8-9 us period) and GPOUT0 (54 us half-period, 0-tick jitter)

<a id="master-swd-rp2350-rv-hazard3"></a>
#### RP2350 (Hazard3) · RP2350A Rev A2 target in Hazard3 RISC-V mode (ARCHSEL=0x3), ADIv6 APB-AP 0xa000 on GP16/GP17

2026-12-25 · Build `runtime-ci` · [Bench record](../evidence/rp2350/arm-riscv-multicore-calibration.md)

- **Attach and identify** · Observed. ADIv6 DPv3 DPIDR 0x4c013477; RISC-V DM APB-AP 0x24770006 (Hazard3 misa 0x40901105, marchid 0x1b, mimpid 0x86fc4e3f)
- **Protocol transfers or TAP scans** · Observed. RISC-V DM System Bus Access (sbcs 0x20000407) auto-increment block transfers and progbuf CSR access
- **Halt, resume and step** · Observed. Dual-core halt/resume on Hazard3 Hart 0+1 (dmcontrol/setresethaltreq)
- **Core registers** · Observed. Hazard3 Hart 0/1 CSRs (misa/marchid/mimpid/mhartid/dpc/mstatus/mie/mcycle)
- **Target memory** · Observed. Verified SRAM upload and 192 calibration/held-out Hazard3 dual-core observations
- **Target reset** · Observed. OTP.ARCHSEL (0x40120158) + WATCHDOG PROC_COLD ARM<->RISC-V dual-core switch and restoration
- **Release and reconnect** · Observed. Restored ARM dual-core mode, verified passive probe pins (outputs: 0) and released SWD lease

<a id="master-swd-blackpill-nrf52840"></a>
#### Nordic nRF52840 (QIAA) · RP2350A Blackpill SWD + 8-pin GPIO/AF/HIL fixture (GP0=nRST, GP1-GP8=P0.31/29/02/P1.15/13/11/P0.10/09)

2026-12-26 · Build `blackpill-connected` · [Bench record](../evidence/nrf52840/silicon-qualification.md)

- **Attach and identify** · Observed. SWD DPIDR 0x2ba01477, AP#0 IDR 0x24770011, CPUID 0x410fc241, FICR PART 0x52840 (QIAA Rev 2)
- **Protocol transfers or TAP scans** · Observed. SWD memory reads/writes across 256 KiB SRAM, 1 MiB Flash, FICR/UICR and Nordic peripheral registers
- **Halt, resume and step** · Observed. DHCSR halt/resume, NVIC quiesce, and BKPT #0 completion across CPU/peripheral, AF and HIL suites
- **Core registers** · Observed. DCRSR/DCRDR core SP, PC and xPSR setup for SRAM execution
- **Target memory** · Observed. SRAM upload/readback, Code RAM (0x00800000) execution and 64 MHz DWT->CYCCNT timing calibration (<=2.15% error)
- **Program and verify** · Observed. NVMC 4 KiB page erase, word write and readback (0x52840ace) at 0x00080000 plus ICACHECNF=0/1 execution
- **Release and reconnect** · Observed. Restored passive nrf52840-supermini policy (outputs: 0) with all probe pins passive after active HIL runs
- **Electrical timing** · Observed. 1 MHz PIO capture (6/6 PASS): 8-pin walk-1 (2020.5 us), 4-ch PWM0 1 kHz (999.86 us, 24.99/49.99/75.01/9.99%), GPIOTE+PPI 2 kHz (500.00 us / 50.00%), UARTE0/1 TX 115200 (27/27 B each), SPIM0 250 kHz; active HIL (5/6 PASS; QDEC open)

<a id="master-swd-blackpill-w600"></a>
#### WinnerMicro W600 (W600-PICO) · RP2350A Blackpill SWD (GP8=PB6/SWDIO, GP7=PB7/SWCLK) + 13-pin GPIO/AF fixture (GP0=RST, GP1=WKUP, GP2-6=PB12-PB8, GP9-14=PB18/PB13-PB17, GP16-17=PA1/PA0)

2026-12-26 · Build `blackpill-connected` · [Bench record](../evidence/w600/silicon-qualification.md)

- **Attach and identify** · Observed. Arm SWD on GP8/GP7, CPUID 0x412fc231 (Cortex-M3 r2p1), FP_CTRL 0x260, DWT_CTRL 0x4f000000 (NOCYCCNT=1), QSPI JEDEC 0x146085 (Puya P25Q80H 1 MiB)
- **Protocol transfers or TAP scans** · Observed. SWD memory reads/writes across 288 KiB SRAM (0x20000000-0x20047FFF), 1 MiB QSPI Flash (0x08000000) and AHB/APB peripherals
- **Halt, resume and step** · Observed. DHCSR halt, resume, single-step, FPB hardware breakpoint hit at 0x080ff002, and WFI completion across 16/16 CPU/peripheral, 8/8 2.4 GHz Wi-Fi Radio, and 4/4 PIO capture suites
- **Core registers** · Observed. DCRSR/DCRDR core R0, SP, PC and xPSR read/write verified
- **Target memory** · Observed. Full 288 KiB SRAM upload/readback, bit-banding (0x22000000/0x42000000), and 40/80 MHz SysTick->VAL WCET/RTA calibration
- **Program and verify** · Observed. Native QSPI controller 4 KiB sector erase, 256 B page program and full readback verification at 0x080ff000 (757 ms)
- **Release and reconnect** · Observed. Saved passive w600-pico policy (outputs: 0) with clean SWD session release
- **Electrical timing** · Observed. 0.5-2 MHz PIO captures (4/4 PASS): 13-pin GPIO walk-1 across PB8-PB18/PA0-PA1, 4-ch 1 kHz PWM (997.67 us, 24.37/48.74/75.63/9.72%), UART1 TX 115200 ('W600PICO\n' 43 B), LSPI 250 kHz (192 clocks, 0x34125aa5)

### Arm SWD via CMSIS-DAP v2 with OpenOCD and GDB

DAP command handling, mock transfers, connection and ownership [tests/test_swd_gpio.c](../tests/test_swd_gpio.c)

<a id="dap-swd-profile-a-f103"></a>
#### STM32F103C8 · Profile A, 470 Ω series harness

2026-12-04 · [Bench record](../docs/characterization.md#debugger-bench-results)

- **Attach and identify** · Observed. OpenOCD 0.12.0 and GDB attach
- **Protocol transfers or TAP scans** · Observed. OpenOCD SWD transfers through CMSIS-DAP v2
- **Halt, resume and step** · Observed. Halt, resume and single-step
- **Core registers** · Observed. Core register access
- **Target memory** · Observed. Reversible SRAM write/readback
- **Breakpoints and watchpoints** · Observed. Hardware breakpoints and watchpoints
- **Program and verify** · Limited. OpenOCD verified the first 4 KiB sector
- **Target reset** · Limited. Software reset-and-halt
- **Release and reconnect** · Observed. Detach, resume and reconnect after client termination

### JTAG via Master CDC raw TAP scans

Sequence codec, chain discovery and synthetic boundary maps [tests/test_jtag_sequence.c](../tests/test_jtag_sequence.c) · [host/tests/jtag.test.js](../host/tests/jtag.test.js) · [host/tests/jtag-discovery.test.js](../host/tests/jtag-discovery.test.js) · [host/tests/jtag-boundary.test.js](../host/tests/jtag-boundary.test.js)

<a id="master-jtag-profile-a2-f103"></a>
#### STM32F103C8 · Profile A2, STM32F103 dual TAP

2026-12-09 · Build `pio-native-20261209` · [Bench record](../docs/profile-a-jtag-discovery-20261205.md#pio-jtag-follow-up)

- **Attach and identify** · Limited. TAP reset and IDCODE discovery
- **Protocol transfers or TAP scans** · Limited. Two-TAP IDCODE and BYPASS scans through 5 MHz requested TCK. Package-matched SAMPLE remains open.
- **Release and reconnect** · Observed. Released JTAG and recovered SWD, flash lock and passive inputs

### JTAG via Explicit CMSIS-DAP JTAG sequence commands

Explicit JTAG command dispatch and scan sequences [tests/test_swd_gpio.c](../tests/test_swd_gpio.c) · [tests/test_jtag_sequence.c](../tests/test_jtag_sequence.c)

<a id="dap-jtag-profile-a2-f103"></a>
#### STM32F103C8 · Profile A2, STM32F103 dual TAP

2026-12-09 · Build `pio-native-20261209` · [Bench record](../docs/profile-a-jtag-discovery-20261205.md#pio-jtag-follow-up)

- **Attach and identify** · Limited. Explicit JTAG connect. Advertised DAP capability is SWD only.
- **Protocol transfers or TAP scans** · Limited. IDCODE and BYPASS at 1 and 5 MHz requested TCK
- **Release and reconnect** · Observed. Released JTAG and recovered SWD

### WCH SWIO (SDI) via Master CDC raw debug-module registers

Mocked begin/transfer, policy fencing and timeout cleanup. PIO waveform evidence is separate. [tests/test_core.c](../tests/test_core.c)

<a id="master-swio-gp16-ch32v003"></a>
#### WCH CH32V003 · CH32V003, GP16 to PD1 through 470 Ω

2026-12-20 · Build `runtime-gpio18` · [Bench record](../evidence/ch32v003/probe-calibration.md)

- **Attach and identify** · Observed. 40 attaches with validated CPBR and DMSTATUS
- **Protocol transfers or TAP scans** · Observed. 4,096 DATA0 read/write pairs with zero mismatches
- **Halt, resume and step** · Limited. Raw halt and resume
- **Core registers** · Limited. Read MISA, DPC, SP and MHARTID
- **Release and reconnect** · Observed. Release, STOP, lease expiry and USB disconnect freed GP16

### WCH SWIO (SDI) via Master CDC with first-party flash and GDB

Mocked flash controller, fixture selection, and GDB packet and session lifecycle tests over loopback. [host/tests/native-debug.test.js](../host/tests/native-debug.test.js)

<a id="first-party-gdb-swio-gp16-ch32v003"></a>
#### WCH CH32V003 · CH32V003, GP16 to PD1 through 470 Ω

2026-12-20 · Build `runtime-gpio18` · [Bench record](../evidence/ch32v003/native-debug.md)

- **Attach and identify** · Observed. Read silicon identity through Master SWIO, attached GDB and reattached after TCP loss
- **Protocol transfers or TAP scans** · Observed. Native DMI operations supporting both the CLI and the GDB server
- **Halt, resume and step** · Observed. Halt, continue, Ctrl-C interrupt and single-step worked on the bench
- **Core registers** · Limited. GDB read the RV32E register file and wrote PC
- **Target memory** · Limited. Read instruction memory and unaligned flash bytes. SRAM writes have offline coverage.
- **Program and verify** · Observed. CLI programmed and verified 3,612 bytes. GDB programmed 4,072 bytes with independent readback.
- **Target reset** · Observed. Native CLI issued a Debug Module reset and verified the hart running
- **Release and reconnect** · Observed. TCP loss, reconnect and repeated detach left the target running, GP16 passive and both indicators low

### Arm SWD via Master CDC with first-party flash and GDB

Mocked medium-density STM32F103 register and run control, flash controller and GDB packet tests. [host/tests/native-debug.test.js](../host/tests/native-debug.test.js) · [host/tests/swd-write32-block.test.js](../host/tests/swd-write32-block.test.js)

<a id="first-party-gdb-swd-profile-a2-f103"></a>
#### STM32F103C8 · Profile A2, 470 Ω series harness

2026-12-20 · Build `a2-native-7604b88` · [Bench record](../evidence/stm32f103/profile-a2-native-debug-stress.md)

- **Attach and identify** · Observed. Master SWD target identity and GDB attachment
- **Protocol transfers or TAP scans** · Observed. DP/AP transfers over Master and native GDB packets
- **Halt, resume and step** · Observed. GDB hardware-stepped two Thumb instructions in SRAM, then reset and resumed
- **Core registers** · Limited. GDB read core registers and wrote PC
- **Target memory** · Observed. GDB SRAM upload, readback and native SRAM stress firmware
- **Program and verify** · Limited. GDB loaded 64 bytes in one erased scratch page. Readback, flash lock and full 64 KiB application hash were verified.
- **Target reset** · Observed. GDB monitor reset halt and return to installed mirror application
- **Release and reconnect** · Observed. Detach left the target running, debug pads passive and both indicators low

### WCH SWIO (SDI) via Ardulink CDC with minichlink and GDB

Fixture selection and shared debug policy, plus a native C regression for GDB detach and reconnect with the patched minichlink socket code. End-to-end SWIO evidence is on hardware. [tests/test_core.c](../tests/test_core.c) · [tests/test_minichlink_detach.c](../tests/test_minichlink_detach.c)

<a id="ardulink-swio-gp16-ch32v003"></a>
#### WCH CH32V003 · CH32V003, GP16 to PD1 through 470 Ω

2026-12-20 · Build `runtime-gpio18` · [Bench record](../evidence/ch32v003/probe-calibration.md)

- **Attach and identify** · Observed. minichlink attach and GDB connect
- **Protocol transfers or TAP scans** · Observed. Ardulink readback and debug operations
- **Halt, resume and step** · Limited. Single-step passed
- **Core registers** · Limited. GDB read PC and SP
- **Target memory** · Limited. Verified flash and read the SRAM mailbox
- **Program and verify** · Limited. 1,788 bytes programmed and read back
- **Target reset** · Limited. minichlink target reboot
- **Release and reconnect** · Observed. Patched minichlink passed five detach cycles with automatic resume and zero reset requests. See [the detach report](../evidence/ch32v003/gdb-detach.md) for the upstream failure and patched hardware results.

### Debug paths awaiting integration

The raw JTAG scan paths cover TAP transport. Arm JTAG-DP, RISC-V JTAG DTM, and Xtensa core-debug workflows have no native target adapter in this inventory. Physical target reset and SWO trace are outside the covered workflows.

## Coverage by architecture and target

Offline suite links may cover only profile selection or selected behavior. A bench record for one target carries no coverage credit for other targets.

### armv5te

[Architecture inventory](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/bl2028n.json) · [Native C core suite](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/tests/test_armv5.c)

| Target | Native C | WASM | Native probe bench evidence |
| --- | --- | --- | --- |
| [Beken BL2028N](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/bl2028n.json) | [ARM/Thumb execution, 174 downloader reads, 360 GPIO mode checks, 18 isolated DMA transfers, concurrent DMA, UART mux gates, timer capture, watchdog retention, serial registers and radio controls](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#bl2028n-native-c) | [Seeded integer multiply and timer stalls, GPIO, UART, physical flash mapping, random input, calibrated timer replay and conditional WCET/RTA with unresolved timer bounds](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#bl2028n-wasm) | [Master and Tunnel CDC](#beken-rom-cuco-z6-n) · [Master and CMSIS-DAP with OpenOCD](#routed-arm9-jtag-cuco-z6-n) |

### cortex-m

[Architecture inventory](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/instructions.json) · [Native C core suite](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/tests/test_basic.c)

| Target | Native C | WASM | Native probe bench evidence |
| --- | --- | --- | --- |
| [STM32C011F6](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/mcu-matrix.json) | [RTC, GPIO, power, SPI, USART and bus timing cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#stm32c011-native-c) | [Clock, flash, ADC and DMA register behavior](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#stm32c011-wasm) | Unrecorded |
| [STM32F103C8](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/mcu-matrix.json) | [SRAM fetch and exception timing, Flash prefetch snapshot, timer output and APB timing, ADC, GPIO, RTC and backup registers](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#stm32f103c8-native-c) | [SRAM and Flash ELF execution, Flash and DMA timing, timer and NVIC avalanche replay, and SPI1/SPI2 plus USART1/2 traffic, SPI2 master DMA, ADC2 regular and dual conversion, Flash programming and erase, CAN1 internal loopback and watchdog resets](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#stm32f103c8-wasm) | [Master CDC and host SWD memory/programmer](#master-swd-profile-a-f103) · [CMSIS-DAP v2 with OpenOCD and GDB](#dap-swd-profile-a-f103) · [Master CDC raw TAP scans](#master-jtag-profile-a2-f103) · [Explicit CMSIS-DAP JTAG sequence commands](#dap-jtag-profile-a2-f103) · [Master CDC with first-party flash and GDB](#first-party-gdb-swd-profile-a2-f103) |
| [STM32F401RC](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/mcu-matrix.json) | [SYSCFG and EXTI cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#stm32f401rc-native-c) | [HSI SRAM, branch and IRQ timing, precise fault, FPU, DMA and UART polling, CRC, SPI and timer modes](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#stm32f401rc-wasm) | Unrecorded |
| [MM32F0010](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/mcu-matrix.json) | [Device-specific native peripheral and timing cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#mm32f0010-native-c) | [Clock and IRQ behavior, TIM14 and instruction trace parity](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#mm32f0010-wasm) | [Master CDC and host SWD memory/programmer](#master-swd-isolated-mm32) |
| [RP2350A](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/mcu-matrix.json) | [Dual-core startup, flash fetch, watchdog, PIO/DMA and timer alarm cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#rp2350a-native-c) | [Dual-core Cortex-M33 silicon replay, PMSAv8 MPU, FPU/DSP, SIO FIFO/Doorbell/Spinlock/Interpolator, DMA, PIO, SHA256, TRNG, PWM, UART, SPI, I2C, ADC and HSTX](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#rp2350a-wasm) | [Master CDC and host SWD memory/programmer](#master-swd-rp2350a-arm-riscv) |
| [STM32H743VIT6](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/mcu-matrix.json) | [Clock and power readiness, GPIO readback and IRQ dispatch](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#stm32h743vit6-native-c) | — | Unrecorded |
| [STM32H723VGT6](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/mcu-matrix.json) | [IRQ dispatch](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#stm32h723vgt6-native-c) | — | Unrecorded |
| [STM32G431CB](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/mcu-matrix.json) | [Profile selection and inventory checks](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#stm32g431cb-native-c) | — | Unrecorded |
| [STM32WB55CG](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/mcu-matrix.json) | [Clock readiness](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#stm32wb55cg-native-c) | — | Unrecorded |
| [Air105 (MH1903S)](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/mcu-matrix.json) | [Clock divisors, GPIO, UART status and IRQ dispatch](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#air105-native-c) | — | Unrecorded |
| [STM32N657X0](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/mcu-matrix.json) | [CPUID, clock and power readiness, GPIO readback and IRQ dispatch](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#stm32n657x0-native-c) | — | Unrecorded |
| [Renesas RA8M1 (R7FA8M1AF)](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/mcu-matrix.json) | [CPUID, protected clocks, ICU, GPIO, SCI status and IRQ dispatch](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#ra8m1-native-c) | — | Unrecorded |
| [Nordic nRF52840 (QIAA)](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/mcu-matrix.json) | [FICR/UICR, CLOCK, GPIO P0/P1, TIMER0-4, RTC0-2, GPIOTE/PPI, ECB AES-128, SAADC, PWM0-3, UARTE0-1, SPIM0-3, NVMC and RADIO](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#nrf52840-native-c) | [Cortex-M4F 1 MiB Flash / 256 KiB SRAM, FICR/UICR, CLOCK, GPIO P0/P1, GPIOTE+PPI, TIMER0-4, RTC0-2, ECB NIST AES-128, SAADC EasyDMA, PWM0-3, UARTE0-1, SPIM0-3, NVMC Flash erase/write and BLE RADIO](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#nrf52840-wasm) | [Master CDC and host SWD memory/programmer](#master-swd-blackpill-nrf52840) |
| [WinnerMicro W600 (W600-PICO)](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/mcu-matrix.json) | [CLK/RST 40/80 MHz, PMU/RTC, DMA Ch0-7, QSPI Flash, Crypto (AES-128/SHA-1/MD5/CRC-32/RNG), GPIOA/GPIOB, TIMER0-5, WDG, UART0-2, LSPI, I2C, PWM, SD_ADC and 2.4 GHz 802.11 b/g/n Wi-Fi MAC/BBP/RF](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#w600-native-c) | [Cortex-M3 r2p1 1 MiB QSPI Flash / 288 KiB SRAM, CLK 40/80 MHz, PMU/RTC, DMA, QSPI Flash, Hardware Crypto, RSA Montgomery commands and IRQ 38 (functional only), GPIOA/GPIOB, TIMER0-5, WDG, UART0-2, LSPI, I2C, PWM, SD_ADC, 2.4 GHz 802.11 Wi-Fi MAC/BBP/RF and calibrated WCET/RTA timing](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#w600-wasm) | [Master CDC and host SWD memory/programmer](#master-swd-blackpill-w600) |

### riscv32

[Architecture inventory](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/riscv-instructions.json) · [Native C core suite](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/tests/test_riscv.c)

| Target | Native C | WASM | Native probe bench evidence |
| --- | --- | --- | --- |
| [RP2350 (Hazard3)](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/riscv-instructions.json) | [Hazard3 instruction execution, atomics and interrupt handling](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#rp2350-rv-native-c) | [Hazard3 execution, ELF/UF2 boot, peripherals and dual-core synchronization](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#rp2350-rv-wasm) | [Master CDC and host SWD memory/programmer](#master-swd-rp2350-rv-hazard3) |
| [WCH CH32V003](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/ch32v003-matrix.json) | [RV32E registers, CHIPID, flash aliasing, Xwchc and missing boot ROM behavior](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#ch32v003-native-c) | [QingKe V2A ISA, PFIC, SysTick loop timing, flash aliasing, snapshots, and seeded timer AF, ADC timing and serial cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#ch32v003-wasm) | [Master CDC raw debug-module registers](#master-swio-gp16-ch32v003) · [Master CDC with first-party flash and GDB](#first-party-gdb-swio-gp16-ch32v003) · [Ardulink CDC with minichlink and GDB](#ardulink-swio-gp16-ch32v003) |
| [WCH CH32V307VCT6](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/ch32v307-matrix.json) | [Register file, CHIPID, illegal instruction handling and unmapped access faults](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#ch32v307vct6-native-c) | [QingKe V4F execution and device peripheral cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#ch32v307vct6-wasm) | Unrecorded |
| [WCH CH32V208WBU6](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/ch32v208-matrix.json) | [QingKe V4C RV32IMAC register file and instruction cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#ch32v208wbu6-native-c) | [QingKe V4C execution, CH579 ETH/USBD peripherals, and WCET/RTA cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#ch32v208wbu6-wasm) | Unrecorded |
| [Espressif ESP32-C3](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/esp32c3-matrix.json) | [IRAM and DRAM aliasing, missing ROM and unmapped access faults](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#esp32c3-native-c) | [RISC-V execution, peripheral state and image loading](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#esp32c3-wasm) | Unrecorded |

### xtensa

[Architecture inventory](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/xtensa-instructions.json) · [Native C core suite](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/tests/test_xtensa.c)

| Target | Native C | WASM | Native probe bench evidence |
| --- | --- | --- | --- |
| [Espressif ESP8266EX](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/esp8266-matrix.json) | [LX106 instruction density, feature gating and region protection](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#esp8266-native-c) | [LX106 execution, ROM boot and virtual peripheral cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#esp8266-wasm) | Unrecorded |
| [Espressif ESP32 (Original)](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/esp32-matrix.json) | [LX6 register windows, loops, floating point and atomic operations](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#esp32-native-c) | [LX6 execution, boot, peripheral and multicore cases](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#esp32-wasm) | Unrecorded |

### mcs51

[Architecture inventory](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/n76e003-matrix.json) · [Native C core suite](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/tests/test_mcs51.c)

| Target | Native C | WASM | Native probe bench evidence |
| --- | --- | --- | --- |
| [N76E003AT20](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/n76e003-matrix.json) | [Opcode metadata, CPU and register behavior, GPIO, Timer 0–3, IC6 capture, PWM pairing and brake, internal clocks, APROM programming, ADC, SPI, I²C master, asynchronous UART, wake-up timer, watchdog, brown-out comparator and interrupt delivery](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#n76e003-native-c) | [Native opcode metadata, timer interrupt WCET, annotated response-time analysis and clock or APROM invalidation](https://github.com/Jozo132/cortex-emu/blob/9e41e1d5092b3dbe41c6d3d8cb10e41934bc5185/coverage/offline-test-report.md#n76e003-wasm) | [Master CDC](#master-nuvoton-icp-n76e003at20) · [Master CDC](#master-nuvoton-icp-n76e003at20-expanded) · [Master CDC](#master-nuvoton-icp-n76e003at20-calibration) · [Master CDC](#master-nuvoton-icp-n76e003at20-seeded) · [Master CDC](#master-nuvoton-icp-n76e003at20-p05) · [Master CDC](#master-nuvoton-icp-n76e003at20-peripherals) · [Master CDC](#master-nuvoton-icp-n76e003at20-response) · [Master CDC](#master-nuvoton-ocd-n76e003at20-expanded) |
