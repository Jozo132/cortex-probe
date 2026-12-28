# BL2028N on CUCO-Z6-N V1.0

2026-12-28. RP2350 Blackpill, isolated 3.3 V board, common ground and 200 Ω per signal. The RP2350 build `jtag-route` was verified by readback. The target ran its original application.

## UART downloader

The passive fixture routes GP9 to RX1 and GP10 to TX1. `bk-info --cen 7` identifies 0x7231c and flash c84016. An 8 ms low pulse on GP7 precedes the 115200 baud link. The host checks both the echoed address and CRC of each 4096-byte flash page. Native reads at physical offsets 0, 0x11000 and 0x3ff000 matched an independent two-pass backup. The full dump was acquired at 460800 baud with bk7231tools. Target flash writes and restoration remain unqualified.

`bk-pins --cen 7` changed each non-UART bonded GPIO to weak pull-down, pull-up, down and up, then restored its original configuration. The first runs saw highs persist on weakly biased inputs. On the `uart-sample` build, the probe disabled its input buffers for 500 µs and reenabled them for 2 µs before each sample. This resolved the persistent highs. Each matching pin followed 0101 on both the MCU and the probe.

| MCU | P20 | P21 | P22 | P23 | P24 | P26 | P6 | P7 | P0 | P1 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Probe | GP3 | GP8 | GP0 | GP6 | GP1 | GP2 | GP4 | GP5 | GP12 | GP11 |

P8, P9, P14, P15, P16, P17 and P28 toggled at the MCU without a matching probe input. P10 and P11 carried the loader and were excluded from the sweep. The host restored the passive fixture after each operation.

### Full flash read and seeded register comparison

The Blackpill CF6088FCDF03D1A3 reported firmware 0.1.0, build `jtag-route`,
profile `blackpill-connected`. The native host CLI at 55804c6 (unchanged
from the bench run) read all 1024 physical pages at 115200 baud. All address
and target CRC checks passed. The 4194304-byte backup has SHA-256
`a5b518699d7400c0497e3184094a75913af2996687c7d917911411fe9a393938`.
This differs from the earlier timing record. Equivalence of the images is
unknown. No erase, program, fuse write or restore was attempted.

With the same downloader connection per sweep, compare 32-bit reads against
the WASM profile at 80 MHz. Use these inclusive hexadecimal ranges in order
at four-byte spacing before shuffling.

```
800000-80000c 802000-802018 802040-802044 802800-802870
802880 802884 8028b8 8028bc 802100-802104 802200-802204
802a00-802a0c 802a40-802a4c
```

For each seed 0x7231c, 0x20521029 and 0x15968001, advance a 32-bit
LCG with multiplier 1664525 and increment 1013904223 before each draw.
Remove the entry at state modulo remaining length. Before correction,
168/174 matched. Silicon consistently returned 0x5500 at 0x8028b8 and
zero at 0x8028bc. After correction all 174/174 matched with no timeouts.

After each permutation, continue the generator for eight weak input modes
per pin in order P20–24, P26, P6–9, P14–17 and P28. Select 0x3c for a set
top bit and 0x2c otherwise. Wait 3 ms after each write, compare mode bits
and sample bit zero. Restore and verify each original mode. UART pins were
excluded from changes. Both runs matched 360/360 mode readbacks each.
In each run 23, 35 and 31 of 120 levels per seed disagreed with the
requested pull, all on P6, P7, P20–24 or P26. Physical levels remain
inconclusive on this probe build. The fixture policy matched its initial
state after each run and GP7 was high with output disabled and no owners.
No alternate-function routing, interrupt delivery or timing bound was tested.

## JTAG

Master scans used TMS GP8, TCK GP3, TDI GP0 and TDO GP6. At requested 50, 250 and 1000 kHz, the reset DR shifted out `01 80 96 15 a1 2b 34 56` for input `a1 2b 34 56 00 00 00 00`. IR capture gave `f1 ff ff ff`. BYPASS returned `a2 56 1d 20` for input `51 ab 0e 10`. All four pins reported input enabled, output disabled and no owners after release.

OpenOCD 0.12.0 used CMSIS-DAP v2, JTAG at 250 kHz, a four-bit IR and its arm966e driver. It detected EmbeddedICE v6 and two breakpoint/watchpoint units. A hardware breakpoint at 0x48344 stopped the ARM core. After removing the breakpoint, a single step advanced PC to 0x48348 and set R0 to 0x58. The CPU resumed. The mapped vectors at 0x10000 and four words copied to 0x3ff000 agreed with the backup. The target driver rejected the generic MRC command. A subsequent connection resumed the core.

A 5.12 s capture at a nominal 200 kHz after debug recorded 4000 consecutive blocks, zero overruns, 42 GP10 transitions, 2696 GP12 transitions and no GP9 transitions. This confirms activity after resume.

## Instruction RAM timing

The follow-up used the same fixture with the OEM image and Timer 0 at nominal 26 MHz. The target executed short read loops from 0x3fe000 with interrupts masked. The measured windows and held-out comparisons are in the [emulator timing record](../../tools/cortex-emu/coverage/bl2028n-timing.json). The 80 MHz core clock is inferred. No independent clock calibration or controlled competing DMA workload was available.

The initial data-stack fetch failed. The debugger also stepped past a breakpoint at the original resume PC, invalidating a register comparison. An instruction RAM attempt returned an invalid CPU mode during restoration and required a CEN restart. Two later trials saved 128 words for a 136-word image. The eight trailing words retained register values. Those trials were excluded. A CEN restart restored the original fill before the corrected tests.

The corrected routine restored its own registers and returned to the original PC before the hardware comparison. Seven sessions passed with all 17 registers, the timer selector and all 136–147 scratch words verified. A further fixed-load run repeated the check. A separate readback found all 147 words restored and the selector at zero. The free-running count continued and the read-only capture latch changed. One attempted session failed the timer or clock precondition before any write.
