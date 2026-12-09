# Profile A passive JTAG discovery, 2026-12-05

One Master connection at a time used RP2350A BlackPill serial `06CA3118C2203560` on the soldered STM32F103 Profile A bench. Native JTAG was implemented in `c7d16de05d09433af9e710f0fa3672a2896ff0bb`; the discovery workflow was committed before bench access in `484fa354a52b27fc3da9b5519cc42159446f2a68`.

The existing ROM-first installer passed for `blackpill-bluepill-profile-a`: RP2350 A2/QFN60, 4 MiB operator-confirmed flash with matching picotool guess, verified full preflash backup and programmed flash readback, passive GPIO startup, both CDC interfaces, Tunnel loopback, and DAP identification/profile check. Installed Master build: `d8ddef73b9155bd2df1384cf`. Built UF2 SHA-256: `6e46d320109f174e7816e3f55de7e03368e48ba5bde7ea36f242dd7b35088177`. Installer regressions passed: 16 CTests and 94 Node tests. Installer report and backup remain in ignored `build/validation/d8ddef73b9155bd2df1384cf/`.

## Measured chain

After selecting ordinary SWD and checking the unchanged observer, Master released SWD, acquired JTAG, sent the SWD-to-JTAG selector (`0xE73C`, LSB first), and reset the TAP state machine. The two independent reset-selected DR reads each shifted 96 bits with TDI held high. The configured half-period was 10 us (nominal ceiling 50 kHz; not independently measured). GP16=TMS, GP17=TCK, GP18=TDI, GP19=TDO. The workflow never acquired or drove D0-D15; passive GPIO status was checked before and after each run.

| TDO-first order | RM0008 Rev 21, sections 31.5-31.7 | Read 1 | Read 2 |
| --- | --- | --- | --- |
| Cortex-M3, 4-bit IR | `0x3BA00477` (mask `0xFFFFFFFF`) | `0x3BA00477` | `0x3BA00477` |
| Boundary TAP, 5-bit IR | `0x06410041` or `0x16410041` (mask `0x0FFFFFFF`) | `0x16410041` | `0x16410041` |
| Shifted-in tail | `0xFFFFFFFF` | `0xFFFFFFFF` | `0xFFFFFFFF` |

Raw TDO per read, bytes in capture order: `7704a03b41004116ffffffff`. The two reads were saved before decoding, as a 24-byte `.tdo` file, SHA-256 `04553239a2861ac8eac4a771bcf46498267ffcad098dc49766d2200290feab9a`.

## Recovery

Both runs released JTAG and reacquired ordinary SWD. Postflight verified the exact 6,956-byte observer (SHA-256 `9f6693551c9402a870e25bb608e7eb7c26ee9b3343057d23c924d1ed8dd75375`), DBGMCU ID `0x20036410`, UID `1f0037000831343039303142`, flash control `0x00000080` (locked), Master INFO with the installed build, and no active driver or output on GP0-GP28.

| Run | Preflight request/ack | Postflight request/ack | Result |
| --- | --- | --- | --- |
| Discovery | `2/2` | `3/3` | Both reads matched; no errors |
| Deliberate host validation failure | `4/4` | `5/5` | Wrong expected boundary ID `0x04100041` rejected both captures; SWD recovery passed |

The failure run changed only the in-memory expectation, not the wire operation. Its capture file was byte-identical to the successful run. A rejected capture request was also covered by the offline transport tests; no physical electrical or USB fault was injected. Raw runs remain in ignored `build/jtag-profile-a/`.

```sh
node host/cli/jtag-profile-a.js --serial 06CA3118C2203560 --output "build/jtag-profile-a/discovery-$(date +%s).json"
```

This verifies raw JTAG IDCODE discovery, not Arm core debugging over JTAG. Full CMSIS-DAP JTAG capability remains unadvertised. No package-matched ST BSDL was supplied. The next milestone needs the original ST boundary-scan description for the fitted `STM32F103C8T6`, medium-density device in LQFP48, with the package map and IDCODE matching the measured boundary TAP. BSDL hash, SAMPLE/PRELOAD decoding, and driven D0-D15 pin-map qualification were not obtained.

## PIO JTAG Follow-up

On 2026-12-09, the same probe and STM32 UID were tested with the reported Profile A2 variant and installed PIO-only build `pio-native-20261209`. The A2 descriptor retains GP16/17/18/19 as TMS/TCK/TDI/TDO; only GP11 was reported moved. Preflight verified the pinned observer and locked flash over SWD, passive probe pins, the runtime routes and A2 pin map, and PA15/PB3 GPIO input configurations. The firmware does not measure voltage or independently establish continuity.

Master JTAG captured the same two IDCODEs and all-one tail twice at a requested 50 kHz. At each requested rate of 250 kHz, 1 MHz, 2 MHz, 3 MHz and 5 MHz, eight reset-selected 96-bit IDCODE scans and eight 66-bit two-TAP BYPASS pattern scans passed. The BYPASS checks exercised TDI and TDO across both TAPs. Explicit CMSIS-DAP JTAG connect and sequence commands passed four IDCODE and four BYPASS scans at each of 1 MHz and 5 MHz. After every rate, the probe released JTAG, reacquired SWD, verified the exact observer and locked flash, received a fresh mailbox acknowledgement, and left all GPIOs passive.

The requested clocks are nominal, not independently measured waveforms. These short tests do not establish maximum reliable speed, long-duration stability, boundary-scan sampling, or Arm debugging over JTAG. CMSIS-DAP still advertises SWD only; its explicit JTAG sequence commands were exercised directly and may not be discovered by standard clients.

## Boundary sampling follow-up

The requested [ST STM32F1 BSDL archive](https://www.st.com/resource/en/bsdl_model/stm32f1_bsdl.zip?download=true) did not return any bytes: HTTP/2 ended with `INTERNAL_ERROR`, and HTTP/1.1 timed out. No vendor file, member name, entity, or hash was verified. The loader and opt-in passive SAMPLE path passed 13 focused tests using authored synthetic BSDL and capture values. Those include package, ID and pin-map rejection, one-bit Cortex-M3 BYPASS alignment, a wrong-map diagnostic, and SWD postflight. No synthetic opcode or cell map was used on hardware.

An ID-only rerun on unchanged build `d8ddef73b9155bd2df1384cf` returned the two 96-bit reads above, with the same 24-byte capture SHA-256. Preflight request/ack was `6/6`; postflight was `7/7`. The observer bytes matched exactly, flash was locked (`0x00000080`), Master INFO reported the same build, and GPIO remained passive before and after. No SAMPLE instruction was selected and no data line was driven. The raw report remains in ignored `build/jtag-profile-a/boundary-milestone-id-only-1796475168.json`.

After obtaining and confirming the original LQFP48 member against `0x16410041`, run the passive-only command by passing its extracted path as `BSDL`:

```sh
node host/cli/jtag-profile-a.js --serial 06CA3118C2203560 --bsdl "$BSDL" --output "build/jtag-profile-a/sample-$(date +%s).json"
```

Driven sampling remains blocked independently of the archive: stimulus requires a live locked-receiver check through the Master SWD lease, which rejects JTAG mode. There is no firmware-controlled, SAMPLE-only handoff that preserves that authorization and bounds capture and release within the drive lease. Do not cache the SWD authorization across arbitrary JTAG operations. Boundary vector length, D0 low/high/low transitions, and all 16 driven pin-map results remain unmeasured.