# N76E003AT20 ICP bench record

2026-12-21. RP2350 A2 Blackpill `CF6088FCDF03D1A3`, profile `blackpill-connected`, build `n76e003-icp-bench`, Pico SDK 2.2.0, Node 22.22.3. Target N76E003AT20 TSSOP20, DID `3650`, CID `da`, silicon revision unreported by this interface. The fixture wired GP15 to RST, GP16 to DAT and GP17 to CLK, with 200 Ω series resistors and shared 3.3 V and ground. The saved fixture survived probe replacement of the application image and reboot. [Wiring and reproduction commands](../../docs/n76e003-icp.md)

The RP2350 image SHA-256 was `f78f87ddef69b1ba94f30b72a58fc0378e20134299c39af8c410b1b08c905eda`. `picotool load -u -v` verified the flashed image, and the application returned the expected build ID after boot.

| Operation | Physical result |
| --- | --- |
| Attach and reads | DID `3650`, CID `da`, and factory/blank CONFIG `ff ff ff ff ff` returned over ICP. The UID opcode from the reference returned the first 12 bytes of APROM on this device. |
| Whole-chip erase | Verified all `0x4800` flash bytes and all five CONFIG bytes as `ff` after reattaching. The target was unlocked. |
| CONFIG | Wrote `ff fe ff ff ff`, read it back, and reattached with 17 KiB APROM and 1 KiB LDROM. |
| Page program | Verified a three-page smoke image, then all 136 APROM and all 8 LDROM pages. A fresh ICP session matched the complete 18,432-byte combined image byte for byte. |
| Cleanup | Explicit release, STOP, 500 ms lease expiry and Master disconnect left GP15–17 input-enabled with output and both pulls disabled and zero driver/observer owners. ICP reattached after each path, with RECOVER after STOP. |
| Reset and execution | ICP exit and RST release ran and subsequent attach succeeded. RST sampled high after settling. Both attempts to observe APROM toggling the shared DAT pin returned only high samples, so application execution after ICP exit remains inconclusive. |
| OCD | `debug --native` reported that run control is unavailable over ICP. Hardware halt, step, resume, breakpoints, live RAM and peripheral access remain open. |
| Wire timing | Bit delays are nominal 2 µs low and 2 µs high for command output. Entry/exit use nominal 60 µs half-period delays. There was no independent edge capture or uncertainty estimate. |

The APROM image used for final whole-array readback had SHA-256 `fa68b8c15adb1f854cdc774c2be07ae98cf21289a593df3b0b3ba79a861a7875`. The LDROM image SHA-256 was `4f9633e177293c451bb5d9d32d9edef39aba411af8e2c7a4b00a9e7242067bca`. They are generated bench inputs. APROM begins with `53 b3 bf 53 b4 bf b2 96 7d ff 7e 10 7f ff df fe de fa dd f6 80 f0`; the remaining byte at offset `i` is `(i * 73 + (i >> 7) * 17) & 255`. LDROM begins with `80 fe`; the remaining byte at offset `i` is `((i - 2) * 73 + 19) & 255`.

Offline checks exercise saved fixture validation, the ICP gate and failed-attach cleanup, adapter selection, flash region and page handling, and idempotent release. 8051 emulator agreement, other device revisions, other LDROM sizes on silicon, locked-target erase, target brown-out behavior, and calibrated timing were not tested.

## Expanded GPIO fixture, 2026-12-22

Applied `host/targets/n76e003-at20-gpio.json` to the same probe and confirmed DID `3650`, CID `da`, and CONFIG `ff fe ff ff ff`. GP2 shares the P0.2/ICPCK net with GP17 and remained passive. The fixture denied a capture request for GP2. GP15–17 were passive after release. The GPIO bench images only replaced the first APROM page. The 22-byte toggle image matched after reopening ICP. GP4 sampled high in 140 of 140 observations of the toggle image and 32 of 32 observations each for the static-low and static-high images. The packed capture path returned 16,000 high samples and zero transitions on GP4 at a nominal 10 kHz, with no overflow. RST sampled high and the probe's GP4 was passive. The observed level could not distinguish the three images, so application execution after ICP exit and the GPIO path remain inconclusive. The target was left with the toggle image.
