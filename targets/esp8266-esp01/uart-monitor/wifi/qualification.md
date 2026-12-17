# ESP8266 PHY and MAC qualification

## Assembly and WCET

Build the Wi-Fi monitor with `pio run -d targets/esp8266-esp01/uart-monitor/wifi`.
This lane uses the Cortex-emu master at or after `5636c4a` with
the Xtensa WCET control-flow fix. From the Cortex-probe root, set
`tool_prefix` to the SDK's `xtensa-lx106-elf-` tool prefix including its
directory, then run:

```sh
project=targets/esp8266-esp01/uart-monitor
elf="$project/wifi/.pio/build/esp01-wifi/firmware.elf"
node host/cli/esp01-phy-inventory.mjs "$elf" "$tool_prefix" "$project/.wicro/esp01-phy.asm" \
  > "$project/.wicro/esp01-phy-inventory.json"
node tools/cortex-emu/scripts/wcet.cjs "$elf" --mcu esp8266 --cycles 2000 --strict --json \
  > "$project/.wicro/esp01-phy-wcet.json"
```

The inventory preserves the full linked disassembly locally and starts at
seven named channel, RF-init, RX, interrupt, TX, and station-state entries.
It inventories two levels of directly named callees. It uses GNU Xtensa
symbol addresses and compares decoded control transfers against the
disassembly. The tested ELF SHA-256 was
`e01818b02226ff7d9c3faa33d2b5065faedd6d40e565c2e952d43d07dd25b94a`.

On that image, 80 inventoried functions had 5,731 visited instructions,
241 indirect transfer sites, and zero disagreements among the compared
control transfers. The decoder reported zero unknown instructions in
those visited CFG blocks after the fix. This is static reachability
within the selected functions. Neither count measures silicon coverage.

The inventory reports candidate values for adjacent `L32R` and indirect
transfers, and candidate register addresses for a literal load immediately
followed by a memory operation using its destination. For example, the
MAC interrupt handler contains candidate reads of `0x3ff20e04` and
`0x3ff210fc`. The latter is beyond the current virtual Wi-Fi window.
These are static candidates. The tool does not infer register semantics
or prove that the loaded literal reached that instruction at runtime.

Strict whole-image WCET rejected the image. At a 2,000-cycle budget it
reported 499 CPU faults and unresolved control flow from `app_entry`.
No WCET bound is published for the Wi-Fi paths. The current model
provides a virtual packet interface. The real PHY/MAC register behavior,
RF timing, interrupt arrival, indirect transfer targets, ROM dependencies,
and loop bounds require their own evidence.

## Silicon observations

Run the instrumented build while the station is disconnected. The
`--phy` option takes 72 synchronous SDK channel-call samples before
running scan, join, and gateway ping. It enables the SDK's receive-only
promiscuous mode for channel selection, leaves the frame callback unset,
and restores the previous SDK channel before returning to station
operation. Supply the demo network passphrase over stdin.

```sh
node host/cli/esp01-wifi.mjs PROBE_SERIAL 'SSID' --phy < passphrase-file
```

| Transition | Samples | Min cycles | Median cycles | Max cycles |
| --- | ---: | ---: | ---: | ---: |
| 1 → 1 | 13 | 46,457 | 47,086 | 116,856 |
| 1 → 6 | 12 | 47,453 | 51,454.5 | 53,040 |
| 6 → 6 | 12 | 46,753 | 48,054.5 | 51,415 |
| 6 → 11 | 12 | 53,237 | 54,495.5 | 58,951 |
| 11 → 11 | 12 | 46,719 | 47,355.5 | 49,330 |
| 11 → 1 | 11 | 56,301 | 56,674 | 59,926 |

The SDK reported an 80 MHz CPU clock. The 116,856-cycle observation
was the first call after entering receive mode. Each selected channel
matched SDK readback. The measured interval ends at the SDK call return
and includes any intervening interrupt service. It does not measure RF
lock or settling. The subsequent full scan took 2.182 s. The join request
took 644 µs to dispatch and reached DHCP completion after 3.118 s.
All three gateway pings replied. The SDK's ping train took 3.021 s.
These elapsed intervals include scheduling and network wait time.

The first peripheral-model candidates are receive status and interrupt
acknowledgement plus channel-control sequencing. Confirm values, ordering,
and timing with an independent trace or narrowly scoped experiment
before assigning register behavior. An external receiver is needed for
RF settling or on-air timing evidence.

[Espressif Non-OS SDK reference for channel selection and sniffer mode](https://www.espressif.com/sites/default/files/documentation/2c-esp8266_non_os_sdk_api_reference_en.pdf)
