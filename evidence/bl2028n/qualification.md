# BL2028N on CUCO-Z6-N V1.0

2026-12-28. RP2350 Blackpill, isolated 3.3 V board, common ground and 200 Ω per signal. The RP2350 build `jtag-route` was verified by readback. The target ran its original application.

## UART downloader

The passive fixture routes GP9 to RX1 and GP10 to TX1. `bk-info --cen 7` identifies 0x7231c and flash c84016. An 8 ms low pulse on GP7 precedes the 115200 baud link. The host checks both the echoed address and CRC of each 4096-byte flash page. Native reads at physical offsets 0, 0x11000 and 0x3ff000 matched an independent two-pass backup. The full dump was acquired at 460800 baud with bk7231tools. Target flash writes and restoration remain unqualified.

`bk-pins --cen 7` changed each non-UART bonded GPIO to weak pull-down, pull-up, down and up, then restored its original configuration. The first runs saw highs persist on weakly biased inputs. On the `uart-sample` build, the probe disabled its input buffers for 500 µs and reenabled them for 2 µs before each sample. This resolved the persistent highs. Each matching pin followed 0101 on both the MCU and the probe.

| MCU | P20 | P21 | P22 | P23 | P24 | P26 | P6 | P7 | P0 | P1 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Probe | GP3 | GP8 | GP0 | GP6 | GP1 | GP2 | GP4 | GP5 | GP12 | GP11 |

P8, P9, P14, P15, P16, P17 and P28 toggled at the MCU without a matching probe input. P10 and P11 carried the loader and were excluded from the sweep. The host restored the passive fixture after each operation.

### Flash and timer checks

The passive fixture was used for CRC-checked reads and bounded sector
updates. A full-sector program failed. Smaller transfers
restored the erased sector and passed byte comparison. All modified
sectors were verified against the initial snapshot after testing.
The original fixture policy and input ownership were restored.

Timer checks compared the two banks using completed snapshots. The
slow bank stopped while gated and resumed after clock enable. The
[measurement record](../../tools/cortex-emu/coverage/bl2028n-timing.json)
separates the initial comparison from the holdout. Clock drift and
capture latency remain unbounded. Startup and output timing depend
on initial device state.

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

## Application and DMA cross-check

Backup SHA-256 `a5b518699d7400c0497e3184094a75913af2996687c7d917911411fe9a393938`. The JTAG fixture above used OpenOCD 0.12.0 at nominal 250 kHz. Eight words at 0x10000 and four at 0x18be0 agreed with the 32-byte payloads in 34-byte records. The copied instruction RAM words at 0x3ff000 agreed with emulation (`4b0eb5f8 4004681c f0000020 4e0cfc1b`). Live MAC words at 0xc0000000 were 6, 0x17dfb and 0xc2b1. BLE reads at 0x900004, 0x900804 and 0x900808 gave 0x0a000800, 0x0a000f00 and 0x8522da90. These are identity and startup checks only. An early UART2 snapshot included the FIFO with empty status 0x1a0000. No data was driven onto UART2.

For each halted-core copy, save the 64 words at 0x401900 and eight channel words at 0x809000 + 32 × channel. Check disabled channel, zero mux and clear flags (0x8090e0 mask 0x3f3f). Clear gate bit 15 at 0x802008. Seed a 32-bit LCG with 0x7231c + 6 × width index + channel. Draw 16 words using multiplier 1664525 and increment 1013904223. Mask each payload to 31 bits. Transfer 1 + ((last payload >> 24) mod 16) beats from 0x401900 to 0x401980. Configuration is ((bytes − 1) << 16) | (width index × 0x50) | 0x301. Compare all 32 destination words, including untouched lanes, against low lanes at four-byte strides.

| Width index | Bits | Bytes in channel order 2, 3, 4, 5, 1, 0 |
| --- | --- | --- |
| 0 | 8 | 4, 12, 3, 10, 13, 6 |
| 1 | 16 | 32, 14, 30, 12, 18, 4 |
| 2 | 32 | 48, 12, 44, 8, 20, 52 |

All 18 corrected cases matched, cleared enable and remaining count, and left channel << 16 in status. Verified scratch, channel and gate restoration, clear flags, resumed CPU and released JTAG pins. Concurrent six-channel tests are emulator-only. No bus timing bound follows.

Before the stride correction a 24-byte channel 0 trial mismatched and a 52-byte channel 1 byte transfer could have reached 0x401a4c beyond saved scratch. Status 0x10000 tripped restoration checks. After CEN restart the entire 0x401a00–0x401a4f range read as 0xee fill. Its pre-test contents were not saved, so preservation cannot be proved. A separate word trial confirmed the last-channel field. The corrected sweep finished with channel 0.

Register definitions use the [Beken driver tree](https://github.com/divadiow/beken_freertos_sdk_release/tree/f4c2a11cc4b510ee331abd2a582f58691c80dc82/beken378/driver). No physical flash programming, fuse writes or RF traffic qualification was performed in this sweep.

### XIP store and original application replay

OpenOCD read 0xffff at logical 0x200000, issued a 16-bit memory write of 0xa55a and read back 0xffff with no reported error. The corresponding physical backup record at 0x220000 was erased. The processor resumed and all four JTAG pins returned to passive state. This tests an XIP bus store only. CPU halfword stores to the emulated read-only instruction window use this behavior. The application exercised a null halfword store at PC 0x201ba after an empty scan. Address zero was not written on silicon.

Native replay used the private dump above, entry 0, nominal 80 MHz, default timing and host random input. No firmware patch, register override or PC skip was used. One billion events including idle reached 0x10000 once, with 3439 supervisor calls, 9930 IRQs, 1183 FIQs and four completed empty Wi-Fi scans. UART output included BLE_STACK_OK and the on-off-plug demo. Execution ended at the event budget in interrupt wait at 0x10b38. A separate 200 million event run included 9154267 idle events, 897 supervisor calls, 2501 IRQs, 419 FIQs and two scans. Inputs vary between runs. The backup digest remained unchanged.

These runs cover boot and offline application activity. They do not establish radio packet exchange, valid fuse data, loaded BL0942 readings, physical flash programming, clock accuracy or worst-case bounds. The emulator reported unsuccessful fuse MAC retrieval. The timing measurements above remain specific to their original workload and image.
