# First-party CH32V003 flash and GDB qualification

2026-12-20. RP2350 Blackpill `runtime-gpio18`, persisted WCH SWIO policy
with Master enabled. CH32V003 PD1 was wired to GP16 through 470 Ω and
reported part ID `0x00310500`. The native Node host driver used the
probe's Master CDC and no programmer subprocess. The probe firmware and
fixture policy stayed in place. GDB 15.1 was used as the RSP test client.

| Operation | Hardware observation |
| --- | --- |
| Attach and register access | Read the DMI identity, SP and PC. GDB read RV32E registers and used a PC write to start the loaded ELF. |
| Memory and run control | Read unaligned flash bytes, read instruction memory, and stepped a compressed instruction. GDB stepped the loaded ELF from `0x0` to `0x54`. |
| CLI flash and reset | `program --native` programmed 3,612 bytes across four 1 KiB pages, compared the pages byte-for-byte, relocked the controller and reset the target. GDB `monitor reset halt` also reset and halted the target. Image SHA-256 `bdd8f35dff78aad7c8756fca74c80ed829e3be9e3c3793545a8e7a699a70d339`. |
| GDB flash | `load` changed the installed image using RSP flash packets. A fresh native session compared all 4,072 bytes at `0x08000000` and checked that the flash controller was locked. Image SHA-256 `a766e0977e6c1210009bae0a7ecf97ed4db3fe87e6d6a719631dfd1c24257db9`. GDB reported 91 bytes/s for this load, including the host-side operations. |
| Release | A raw RSP client continued, interrupted, dropped TCP, reconnected and detached twice. DMSTATUS was `0x004f0c82` after detach. GP16 was passive with no owner, GP24 and GP25 low. GPIO capture found 116 edges on GP12 and 90 on GP2 in 8 ms at 1 MHz after independent verification. |

This evidence covers the CH32V003 Master SWIO path. STM32F103 SWD
register and run-control operations were exercised with a mock memory
adapter. Breakpoints, watchpoints and electrical wire timing were outside
the native qualification. The flash sequences use the documented
standard page erase and halfword program operations.
[WCH CH32V003 reference manual](https://ch32-riscv-ug.github.io/CH32V003/datasheet_en/CH32V003RM.PDF#page=179)
