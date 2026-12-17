# ESP-01 UART test monitor

The ESP8266 runs a small monitor from RAM. Load an Xtensa LX106 CALL0
function into a 1 KiB IRAM slot, pass four 32-bit arguments, and read
back the return value and CPU cycles. Uploading a function does not
write flash. The monitor inherits the ROM UART settings (74880 baud,
8N1 on this fixture).

## Build and first boot

From the repository root with Wicro in an adjacent checkout:

```sh
node ../wicro/packages/wicro/bin/wicro.js build --project=targets/esp8266-esp01/uart-monitor
```

The ROM image is in `.wicro/build/firmware.bin` under the project.
The Wicro bare-metal board recipe defaults to a 4 MiB flash header.
For an eventual flash installation on this fixture, use the uploader's
ESP8266 **1 MB** flash-size setting. A first boot can use the ESP8266
ROM loader's RAM-load operation instead. Enter the ROM loader by
holding IO0 low during reset. The current probe fixture can pulse
RST, with IO0 left under external control. A watchdog reset after a
RAM-only boot returns to the image in flash.

## Call an uploaded function

After the monitor has booted, use the probe firmware with the UART
tunnel and run:

```sh
printf '\060\042\200\200\000\000\000\000' > /tmp/esp01-add.bin
node host/cli/esp01-monitor.mjs 22FAAD0DBB8CB83E /tmp/esp01-add.bin 37 0c
```

The example is `add a2, a2, a3; ret` with alignment padding. The expected
return field is `00000043`. The client accepts up to four hexadecimal
arguments. Omit the file to query the monitor version and slot state.

Payload entry is at byte zero. Use position-independent code, or link
it at `0x40107c00` and place the entry at that address. Include any
literal pools in the uploaded bytes. Use the CALL0 ABI, preserve its
callee-saved registers, and return a 32-bit result in a2. There is no
dynamic relocation, separate data loader, or SDK. The reported cycle
delta includes call and return overhead. Measure an empty function to
establish overhead before using the results for calibration.

| Request | Response |
| --- | --- |
| `I` | `INFO 1 <slot-base> <loaded-size>` |
| `L <crc32> <hex-bytes>` | `OK load` after checking length and CRC |
| `R <a0> <a1> <a2> <a3>` | `RUN` then `OK <value> <cycles>` |

Requests are newline terminated. Integer fields are eight hexadecimal
digits and the image is 4–1024 bytes in multiples of four. A rejected
upload preserves the previous image. Reset invalidates the slot.

## Watchdog

The monitor configures the hardware watchdog for single-stage reset,
feeds it while waiting for UART, and stops feeding before calling the
function. The nominal timeout is about 1.7 seconds at 80 MHz. Use a
trusted self-loop function to qualify this path on hardware. Check for
the ROM watchdog reset banner and, for a flash-installed monitor, a
fresh `ESP01-MON 1` banner and an empty slot. Payloads run with hardware
privileges and can change watchdog state or I/O.

The firmware image was built and its Xtensa ELF layout checked. Hardware
execution and watchdog timing remain unqualified. The current emulator
interprets the watchdog reload selector as a literal tick count and
cannot qualify this watchdog path.
