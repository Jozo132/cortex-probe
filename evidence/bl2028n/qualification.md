# BL2028N on CUCO-Z6-N V1.0

2026-12-28. RP2350 Blackpill, isolated 3.3 V board, common ground and 200 Ω per signal. The RP2350 build `jtag-route` was verified by readback. The target ran its original application.

## UART downloader

The passive fixture routes GP9 to RX1 and GP10 to TX1. `bk-info --cen 7` identifies 0x7231c and flash c84016. An 8 ms low pulse on GP7 precedes the 115200 baud link. The host checks both the echoed address and CRC of each 4096-byte flash page. Native reads at physical offsets 0, 0x11000 and 0x3ff000 matched an independent two-pass backup. The full dump was acquired at 460800 baud with bk7231tools. Native bulk throughput, target flash writes and restoration remain unqualified.

`bk-pins --cen 7` changed each non-UART bonded GPIO to weak pull-down, pull-up, down and up, then restored its original configuration. The first runs saw highs persist on weakly biased inputs. On the `uart-sample` build, the probe disabled its input buffers for 500 µs and reenabled them for 2 µs before each sample. This resolved the persistent highs. Each matching pin followed 0101 on both the MCU and the probe.

| MCU | P20 | P21 | P22 | P23 | P24 | P26 | P6 | P7 | P0 | P1 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Probe | GP3 | GP8 | GP0 | GP6 | GP1 | GP2 | GP4 | GP5 | GP12 | GP11 |

P8, P9, P14, P15, P16, P17 and P28 toggled at the MCU without a matching probe input. P10 and P11 carried the loader and were excluded from the sweep. The host restored the passive fixture after each operation.

## JTAG

Master scans used TMS GP8, TCK GP3, TDI GP0 and TDO GP6. At requested 50, 250 and 1000 kHz, the reset DR shifted out `01 80 96 15 a1 2b 34 56` for input `a1 2b 34 56 00 00 00 00`. IR capture gave `f1 ff ff ff`. BYPASS returned `a2 56 1d 20` for input `51 ab 0e 10`. All four pins reported input enabled, output disabled and no owners after release.

OpenOCD 0.12.0 used CMSIS-DAP v2, JTAG at 250 kHz, a four-bit IR and its arm966e driver. It detected EmbeddedICE v6 and two breakpoint/watchpoint units. A hardware breakpoint at 0x48344 stopped the ARM core. After removing the breakpoint, a single step advanced PC to 0x48348 and set R0 to 0x58. The CPU resumed. The mapped vectors at 0x10000 and four words copied to 0x3ff000 agreed with the backup. The target driver rejected the generic MRC command. A subsequent connection resumed the core.

A 5.12 s capture at a nominal 200 kHz after debug recorded 4000 consecutive blocks, zero overruns, 42 GP10 transitions, 2696 GP12 transitions and no GP9 transitions. This confirms activity after resume. Bus contention and physical clock uncertainty remain unmeasured.
