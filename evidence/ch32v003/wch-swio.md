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

## Ardulink flash and GDB qualification

Same fixture, with `blackpill-wch-swio` build `wch-swio-standard` loaded
from the serial-matched RP2350 BOOTSEL volume. Its UF2 SHA-256 was
`8c21cb9ce28a1117708bc85a0a1ae22c89a272ab6bb5b7c35f34380e66e1e0f9`.
The Linux host used minichlink at upstream revision
`ea8b51574c3a09bee56667cc07f9f6cfd9f1f204`.

| Check | Observation |
| --- | --- |
| Standard client | minichlink selected the Ardulink Tunnel and reported CH32V003, 16 KiB flash and part type `00-31-05-00` |
| Flash and reboot | Programmed 192 bytes from `0x08000000`, verified the full written range byte-for-byte, and rebooted |
| GDB | Connected on TCP 3333, read PC and GPRs, read boot signature `0x12345678` at SRAM address `0x20000000`, single-stepped in the boot alias and detached |
| Tunnel ownership | Split requests and partial-frame timeout passed. Master disconnect preserved Tunnel ownership. STOP, release, disconnect and 30-second inactivity returned GP16 to a passive, unowned input |
| Probe LEDs | Previous firmware drove GP24 and GP25 high in Replay. The active-high profile drove both low at idle after release, disconnect and expiry |
| Master/Tunnel compatibility | Master `swio-info` passed. Tunnel software loopback returned 256 bytes |
| Local regression | 33 native and 210 host tests passed. Firmware CI built and validated four profile images |

The test image's SHA-256 was
`b584f32e6c31e294cb789fc5fc543bc1417f8d327ae27c1a75fbbf14b6e38172`.
It writes the SRAM boot signature and runs an increment loop. It remains
on the target. The hart was left running with GP16 released and both LED outputs low. GDB symbols used the address-zero flash alias. A direct GDB
register assignment through the tested upstream stub did not take effect.
The bench qualified register reads, stepping and detach through GDB, and
byte-for-byte flash programming through minichlink's programmer command.

```sh
node host/cli/cortex-probe.js --serial 22FAAD0DBB8CB83E program build/wch-swio-standard/fixture.bin
node host/cli/cortex-probe.js --serial 22FAAD0DBB8CB83E debug
gdb-multiarch build/wch-swio-standard/fixture-alias.elf -ex 'target remote localhost:3333'
```

[Upstream Ardulink client](https://github.com/cnlohr/ch32fun/blob/ea8b51574c3a09bee56667cc07f9f6cfd9f1f204/minichlink/ardulink.c)

## Runtime fixture qualification

The same probe and target ran the default `blackpill-connected` firmware
with build ID `runtime-fixture`. The migration UF2 SHA-256 was
`5bcc87721af9815a8769ee161a0f49b89360a00420b0238715e7f6c989fd7013`.
All policy changes below used that installed image.

| Check | Observation |
| --- | --- |
| Persistent ARM policy | ARM pin routes, Master/CMSIS-DAP/JTAG selection and a stored receiver policy matched after application reboot |
| Persistent disabled policy | Master ARM and WCH debug entry points rejected before and after reboot |
| Ardulink-only policy | CDC Tunnel read debug part `0x00310500`; raw Master SWIO was denied |
| Persistent WCH policy | GP16/PD1, the 16-channel pin map and both USB interfaces restored after reboot. Raw Master attach returned CPBR `0x00010403` and running DMSTATUS `0x004f0c82` |
| GDB after migration | Read the existing SRAM boot signature, stepped from PC `0x10` to `0x14` and observed `t1` increment by one |
| Policy isolation | Rejected pin overlap and WCH output grants. An active Master or Ardulink SWIO lease fenced policy changes |
| Passive HIL | `node modules/tests/board.mjs 22FAAD0DBB8CB83E` passed dynamic module load, run, parameter updates, stop and release |
| Idle fixture | CH32V003 running the existing image, GP16 passive and unowned, GP24/GP25 low |

ARM persistence was checked through policy readback on the CH32V003
fixture. ARM target transfers and driven WCH HIL were outside this
campaign. Native flash tests exercise an interrupted policy write and
fallback to the preceding valid record.

```sh
node host/cli/cortex-probe.js --serial 22FAAD0DBB8CB83E fixture host/targets/ch32v003-blackpill.json
node host/cli/cortex-probe.js --serial 22FAAD0DBB8CB83E reboot
node host/cli/cortex-probe.js --serial 22FAAD0DBB8CB83E fixture
node host/cli/cortex-probe.js --serial 22FAAD0DBB8CB83E swio-info
```

## GP16/GP17 runtime roles

2026-12-20, same Blackpill and CH32V003 fixture, using the
`runtime-gpio18` build of the default `blackpill-connected` firmware.
UF2 SHA-256 `b4148b4b43c4b62b1fd7a77c130d6db7442b0c5d59cd90676c567a71b718463a`.
The previous fixture record loaded after the firmware update. Subsequent
role switches used runtime policy and retained the same build.

- Finite, packed, RLE and streamed PIO capture accepted the `0x30000`
  GPIO mask. A separate static check observed GP16 high in both GPIO
  status and 32-bit capture words. GP17 had no external stimulus.
- The existing edge Module took both GPIO bindings, reported the full
  input mask, and released them. Ten 40 ms runs at a 5 ms Module period
  completed after correcting the duration/cutoff completion race.
- UART0 policy survived a reboot and was passive before CDC DTR. Opening
  Tunnel at 1,200 baud routed GP16 as TX and GP17 as RX. A CDC write
  changed the physical TX pad level and it returned high at idle.
  Closing Tunnel released both pins. External UART receive traffic and
  an Arduino or other bootloader upload were outside the fixture test.
- Conflicting debugger, JTAG, data-map and UART assignments were
  rejected. The WCH policy was restored at the end, with the hart
  running and both pins passive.

Native CTest passed 33 tests, including 32-bit stream masks and
receiver rules. The host suite passed 210 tests. Firmware CI built and
validated four images. The live checks used the ignored
`build/runtime-gpio18/verify.mjs` bench runner.
