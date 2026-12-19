# CH32V003 hardware SWIO qualification

2026-12-19, RP2350A Blackpill serial `22FAAD0DBB8CB83E`, CH32V003F4P6
(TSSOP20), shared 3.3 V and ground. GP16 connects through 470 Ω to
PD1/SWIO (pad 18). The GP22-to-PD7 reset path stayed passive during the
campaign. No external SWIO pull-up was reported or added.

The probe ran `blackpill-wch-swio` build `wch-swio-qualified`, built with
Pico SDK 2.2.0 and Arm GNU 13.2.1. The UF2 SHA-256 was
`80e8158c83f89ac6e9031273b1dbfd65576dbd1a05de41a4303df29d85bdbd10`.
Installation used the RP2350 BOOTSEL volume with its serial verified. The
running build ID was checked after reconnection. No target flash operations
or independent probe flash readback were performed.

| Check | Observation |
| --- | --- |
| SDI initialization | CPBR `0x00010403`, CFGR `0x5aa50401`, DMSTATUS `0x004f0c82` |
| Debug register reads | HARTINFO `0x002120f4`, WCH debug part register `0x00310500` |
| Hart halt and resume | DMSTATUS `0x004f0382` halted and `0x004f0c82` resumed |
| Abstract CSR read | `misa = 0x40800014`, ABSTRACTCS `0x08000002` |
| DATA0 write/read | 256 matched pairs with the hart halted |
| Reattach | 32 attach/release cycles, eight matching CPBR reads per cycle |
| Teardown | GP16 passive and unowned on release, STOP, 250 ms lease expiry and USB disconnect |
| Profile fencing | Raw ARM SWD and JTAG begin requests rejected |

The DATA0 campaign included zero, all ones, alternating bits, and single
bits at both ends, followed by 250 xorshift32 patterns using seed
`0x92e5a041` and shifts 13, 17, 5. The final state was a running hart and
passive GP16. Earlier open-drain-only bench trials returned all zeros.
Driving the rising edge and the end of each response slot yielded stable
register reads on this fixture.

The PIO tick is nominally 100 ns. Pulse widths, turnaround margin and
uncertainty were not measured independently. Results establish functional
transport on this fixture. Other WCH targets, alternate wiring, flash
programming and HIL peripheral behavior remain unqualified.

```sh
cmake -S . -B build/wch-swio -G Ninja -DPICO_SDK_PATH="$PICO_SDK_PATH" \
  -DPROBE_PROFILE=blackpill-wch-swio -DPROBE_BUILD_ID=wch-swio-qualified \
  -DPROBE_LED1_ACTIVE=0 -DPROBE_LED2_ACTIVE=0
cmake --build build/wch-swio
node host/cli/cortex-probe.js --serial 22FAAD0DBB8CB83E swio-info
ctest --test-dir build-tests --output-on-failure
npm --prefix host test
node scripts/ci.cjs firmware
```

[WCH QingKeV2 Microprocessor Debug Manual](https://github.com/openwch/ch32v003/blob/main/RISC-V%20QingKeV2%20Microprocessor%20Debug%20Manual.pdf)
