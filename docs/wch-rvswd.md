# WCH 2-Wire RVSWD Native Debugger & Flasher

`cortex-probe` ships a native **2 MHz PIO WCH 2-wire RVSWD** transport in the standard `blackpill-connected` RP2350 firmware (`PROBE_DEBUG_WCH_RVSWD`, capability `wchRvswd`), supporting **CH32V307VCT6** (`QingKe V4F`) and **CH32V208WBU6** (`QingKe V4C`) without an external WCH-LinkE.

## Transport & Wiring

- **Protocol**: WCH 2-wire RVSWD 52-bit short-packet framing (MSB-first, even parity) implemented in `firmware/swio/rvswd.pio` and `firmware/swio/rvswd.c`.
- **Default pins**: `GP16 = SWDIO`, `GP17 = SWCLK` (no external `nRST` required; reset is performed over `DMCONTROL.ndmreset`).
- **Bus exclusivity**: Disconnect any external WCH-LinkE Mini from SWDIO/SWCLK when using native RVSWD to avoid line crosstalk.
- **Fixture policies**:
  - `host/targets/ch32v307-blackpill.json`
  - `host/targets/ch32v208-blackpill.json`

## Native Debugger Capabilities (`host/src/debug/wch-rvswd.js`)

- **Target auto-detection**: Reads `CHIPID` (`0x1FFFF704`) and `ESIG_FLACAP` (`0x1FFFF7E0`) to distinguish `ch32v307` (`0x30700518`, 256 KiB / 64 KiB default) and `ch32v208` (`0x2080053c`, 128 KiB zero-wait flash / 64 KiB SRAM).
- **Run control & GDB/RSP**: Halt, single-step, resume, reset, 32 GPRs + PC, arbitrary CSR read/write, FPU registers (`f0`–`f31`, `fcsr`) on `QingKe V4F`.
- **Breakpoints**: Up to 4 hardware triggers (`tselect`/`tdata1`/`tdata2` with WARL verification) plus SRAM `c.ebreak` software breakpoints.
- **Option bytes & readout protection**: Read/write option bytes (`RDPR`, `USER`/`SRAM_CODE_MODE`), including unlocking factory `RDPR = 0xff` → `0xa5`.
- **Fast native flash programming**:
  - Uploads a 264-byte resident RV32I 256-byte fast-page SRAM flash stub (`PAGE_ER` + `PAGE_PG` + `PG_STRT` + relock + `ebreak`) at `0x20006000` (with 4 KiB page buffer at `0x20006200`), skipping unchanged 4 KiB pages and verifying every written page.
  - Issues a clean `DMCONTROL` reset-and-halt (`ndmreset` + `haltreq`) before uploading the stub so active PFIC interrupts (e.g. BLE `BB_IRQ`/`LLE_IRQ`, `RTC`, `ETH`), DMA, or non-HSI clocks from prior firmware cannot preempt or stall programming.
  - Measured throughput on live silicon: **~4.5–4.6 KB/s** (**906–907 ms per 4 KiB page**; 130 KiB BLE firmware in **28 s**).

## Quick Commands

```sh
# Select fixture policy (no probe reflash needed)
node host/cli/cortex-probe.js --serial <SERIAL> fixture host/targets/ch32v208-blackpill.json

# Program firmware natively via 2 MHz PIO RVSWD
node host/cli/cortex-probe.js --serial <SERIAL> program firmware.bin --native

# Launch native GDB/RSP server
node host/cli/cortex-probe.js --serial <SERIAL> debug --native --gdb-port 3333
```

## Qualified Dev Board Pinouts

### CH32V208_ETH (`303CH32ETH0`, CH32V208WBU6)
- `GP16`: `SWDIO` (`PA13`), `GP17`: `SWCLK` (`PA14`)
- `GP15`: `BOOT0`
- `GP14`: `USBD+` (`PA12`), `GP13`: `USBD-` (`PA11`)
- `GP12`: `USART2_TX` (`PA2`), `GP11`: `USART2_RX` (`PA3`)
- Ethernet LEDs: `PC1` = Green Link (active-low), `PC0` = Yellow Activity (active-low)
