# ESP-01 UART test monitor

The ESP8266 runs a small monitor from RAM. Load an Xtensa LX106 CALL0
function into a 1 KiB IRAM slot, pass four 32-bit arguments, and read
back the return value and CPU cycles. Uploading a function does not
write flash. The monitor uses 115200 baud, 8N1 and a 26 MHz crystal.
The ROM boot banner on this fixture uses 74880 baud.

## Build and first boot

From the repository root with Wicro in an adjacent checkout:

```sh
node ../wicro/packages/wicro/bin/wicro.js build --project=targets/esp8266-esp01/uart-monitor
```

The ROM image is in `.wicro/build/firmware.bin` under the project.
The Wicro bare-metal board recipe defaults to a 4 MiB flash header.
For an eventual flash installation on this fixture, use the uploader's
ESP8266 **1 MB** flash-size setting. The bench loader below uses only ROM
RAM commands and leaves the existing flash image intact.

```sh
image=targets/esp8266-esp01/uart-monitor/.wicro/build/firmware.bin
node host/cli/esp01-monitor-qualify.mjs 22FAAD0DBB8CB83E "$image" --load-only
```

The probe enters the ROM loader by pulling IO0 and RST low, releasing RST,
then releasing IO0. The installed bridge must support loader reset through
the Master port. A watchdog reset after a RAM-only boot returns to the
program in flash.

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
function. The hardware watchdog is configured for a single-stage reset with reload
selector 11. The bench test observed the ROM banner about 2.59 s after
receiving `RUN`. That is a host observation, including USB and reboot
latency, with no calibrated watchdog bound. Payloads run with hardware
privileges and can change watchdog state or I/O.

Run the silicon qualification without `--load-only`:

```sh
node host/cli/esp01-monitor-qualify.mjs 22FAAD0DBB8CB83E "$image"
```

Pass `--installed` to qualify the monitor already installed in flash. This
also checks that the watchdog reboot returns to a fresh monitor with an
empty slot. RAM-mode qualification accepts the original AT firmware or
the installed monitor after reset.

## Silicon results

The monitor was installed on the 1 MiB ESP-01 after saving a full flash
backup locally and matching it against the target's flash MD5. The 3536-byte
monitor image matched flash readback. A subsequent suite ran from flash
boot and a separate host invocation uploaded and ran a function after
reconnecting.

| Capability | Verified on the connected ESP-01 |
| --- | --- |
| UART0 and monitor protocol | 115200 baud through the probe tunnel. Empty slot, bad CRC, malformed arguments, maximum payload and oversized-line recovery. |
| LX106 execution | Parameterized arithmetic and wraparound, shifts and XOR, 32-bit stack store, byte and halfword loads, conditional and backward branches. Addition returned `0x43` in 21 cycles including call overhead. The branch and memory payload took 33, 34, 124 and 1558 cycles for 0, 1, 16 and 255 iterations. |
| GPIO2 | Input read low during the open-drain pulse and high after release. GP12 independently captured a 1001 µs low pulse at 1 MHz sampling for a 52,000-cycle delay. Sample spacing is 1 µs. Probe clock and pad threshold uncertainty were not calibrated. |
| FRC1 | One-shot level alarm assertion and clear at prescalers 1, 16 and 256. The recorded CPU-cycle counts were 80029, 80029 and 81723 for loads of 80000, 5000 and 320 ticks. |
| FRC2 | Enabled counter advanced 51996 ticks over a 52000 CPU-cycle wait. |
| I2S TX DMA | Three consecutive two-descriptor transfers reported EOF on descriptor 2 without a receive-link descriptor error. No I2S pins were remapped. |
| Hardware watchdog | Non-returning RAM payload produced ROM reset cause 4 and rebooted into the installed monitor with an empty slot. |

The flash backup is private fixture data and lives under the ignored
`.wicro/backups` directory.

## Seeded harness sweep

Use the connected-fixture probe firmware with both open-drain reset routes.
The sweep loads the calibration monitor via the ROM RAM loader, runs the
baseline qualification, and resets back into the installed flash image.

```sh
node host/cli/esp01-monitor-qualify.mjs 22FAAD0DBB8CB83E "$image" --sweep 8266015e
node host/cli/esp01-monitor-qualify.mjs 22FAAD0DBB8CB83E "$image" --sweep 31415926
```

Both seeds passed 219 cases each on the connected ESP-01. The sweep varies
GPIO pulse width, UART bytes, timer reload, HSPI transfer length and data,
RTC scratch contents, I2S DMA buffer length and data, and LX106 arguments.
It also checks bounds on mux selectors and peripheral operations.

| Probe → ESP-01 route | Silicon evidence |
| --- | --- |
| GP10 → RX/GPIO3 and GP11 ← TX/GPIO1 | UART0 ROM boot and RAM loader, command traffic, and 32 randomized CPU reference results per seed at 115200 baud. |
| GP12 ← GPIO2 | Ten timed open-drain pulses, 12 four-byte bursts each for UART1 TX and UART0 backup TX, and eight I2S TX word-select captures per seed. |
| GP13 ↔ GPIO0 | ROM loader strap and ten timed open-drain pulses per seed. |
| GP14 → EN and GP15 → RST | Independent open-drain pulses returned to high-impedance inputs. The ROM reported reset causes 1 and 2 respectively and booted from flash. |

| ESP8266 pad | Function-select readback and restore |
| --- | --- |
| GPIO0 | GPIO, SPI CS2, clock output |
| GPIO1 | UART0 TX, SPI CS1, GPIO, RTC clock backup |
| GPIO2 | GPIO, I2S TX word select, UART1 TX, UART0 backup TX |
| GPIO3 | UART0 RX, GPIO |

GPIO3 I2S data and XTAL clock output are blocked while GP10 drives
UART RX. Both conflicting selectors and all 17 unlisted selectors on
these four pads were rejected in each sweep. SPI CS1, SPI CS2 and the
clock-output routes have mux readback evidence only.

Per seed, FRC1 passed 24 cases across divisors 1, 16 and 256. HSPI
passed 16 buffer and 16 controller start/completion cases. RTC user RAM
passed 16 write/read/restore cases. I2S TX DMA passed all 16
word-aligned buffer lengths from 4 to 64 bytes per descriptor by
reporting EOF at the second descriptor without a descriptor error.
The baseline FRC2 counter and watchdog reset passed on both runs.

The probe sampled GPIO and serial waveforms at 1 MHz. The pulse window
was ±5 µs around the requested width. The reference clock and input
threshold uncertainty were not calibrated. When selecting GPIO0, an
initial low interval of about 90 µs was observed on the fixture. The
checker examines all complete low intervals for the requested pulse.

External HSPI waveforms, I2S bit clock and payload data, DMA RX, ADC,
CPU interrupt delivery and Wi-Fi RF timing remain unqualified by this
fixture sweep.

## Wi-Fi monitor build

The SDK build uses the same UART framing and RAM upload handler as the
bare-metal monitor. It adds station-mode Wi-Fi at 115200 baud. The
calibration build remains separate because SDK scheduling and the
115200-baud Wi-Fi build's CPU clock can affect timing. The SDK build
uses the SDK watchdog and reports its own IRAM base with `I`. The
bare-metal peripheral qualification commands are specific to the
calibration build.

```sh
pio run -d targets/esp8266-esp01/uart-monitor/wifi
node host/cli/esp01-wifi.mjs PROBE_SERIAL 'SSID' < passphrase-file
```

The build produces a 1 MiB-layout ESP8266 SDK image under `wifi/.pio/build`.
Keep the passphrase file outside Git. The CLI passes credentials through
stdin and does not print them. The firmware configures station credentials
in RAM and disables SDK persistence.

| Request | Response |
| --- | --- |
| `W SCAN` | One `AP <channel> <RSSI> <auth> <BSSID> <hex SSID>` line per result, then `OK scan <count>`. Hidden SSIDs have an empty field. |
| `W JOIN <hex SSID> <hex passphrase>` | `OK join <station IPv4> <gateway IPv4>` after association and DHCP. |
| `W PING` | `OK ping <gateway IPv4> <replies> <last RTT ms>` for a three-packet ICMP test. |

On the ESP-01, the custom image passed target-side flash checksum
verification. The live scan returned five APs. Association and DHCP
succeeded on the demo AP, and its gateway returned all three ICMP echoes.
A RAM function uploaded afterward returned the expected arithmetic value.
The SDK build's watchdog timing was not qualified in this run.
