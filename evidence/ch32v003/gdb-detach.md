# CH32V003 GDB detach over Ardulink

2026-12-20. CH32V003 SWIO on PD1 through 470 Ω to RP2350 GP16. The
Blackpill ran the installed `runtime-gpio18` build and saved WCH fixture.
GDB 15.1 connected through minichlink and the probe's Ardulink Tunnel.
The installed 4,072-byte AF campaign image had SHA-256
`a766e0977e6c1210009bae0a7ecf97ed4db3fe87e6d6a719631dfd1c24257db9`.
The image, probe firmware and saved policy stayed in place for the test.

| Host build | GDB detach and disconnect | State after host exit |
| --- | --- | --- |
| Upstream minichlink `45ebf8e615a665619160bc798b3a51094c6f38e5` | `D` resumed the hart and received `OK`. TCP EOF then issued another halt. SIGTERM interrupted that second cleanup before resume. | DMSTATUS `0x004f0382` (halted). Zero GP12 and GP2 edges in 8 ms. GP16 was passive. |
| Patched minichlink `ac01a33c913ae4d9d70a7d07483ae38822154df5` | Five attach, register read, single-step and detach cycles on one server. Each `D` received `OK` after exactly one resume request. The trace contained zero halt requests after EOF and zero DMCONTROL reset requests. The server was terminated at the fifth EOF. | DMSTATUS `0x004f0c82` (running). 202 GP12 and 108 GP2 edges in 8 ms at 1 MHz. GP16 was passive with no owner. GP24 and GP25 were low. |

The standard `cortex-probe debug` command picked up the installed
patched binary and passed one additional cycle with normal shutdown.
DMSTATUS was `0x004f0c82`, GP16 was passive, and both LEDs were low.

The patched host was built from ch32fun commit
`ea8b51574c3a09bee56667cc07f9f6cfd9f1f204`. The two minichlink identifiers
in the table are build source checksums. The bug and fix are in the host
GDB stub's handling of TCP disconnect. The first detach performs target
cleanup and replies `OK`. Any later disconnect for that GDB session
reuses the completed cleanup.

The [build helper](../../scripts/build-minichlink.sh) runs an
[offline C regression](../../tests/test_minichlink_detach.c) against the
patched socket code. It checks the detach reply, retransmission, cleanup
after a client exits without detach, reconnection, and server shutdown
with and without explicit detach. The procedure and hardware prerequisites
are in the [runbook](../../docs/hardware-testing-runbook.md#ch32v003f4p6-quick-start).
This run qualifies debugger release, reconnection and execution after
detach on this fixture. Breakpoint behavior and SWIO electrical timing
were outside this run.
