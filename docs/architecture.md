# Architecture and safety

The instrument does not depend on Cortex-emu and does not assume target CPU architecture. Firmware integrates the board policy, resource manager, dispatcher and USB services in one foreground loop. TinyUSB owns USB interrupt delivery; application reservations are validated and committed in the same foreground context. Run time budgets cap Master input and Tunnel processing per pass and prioritize control over Tunnel and DAP. SWD and raw JTAG operations can access a connected target; reset and target programming are not implemented as dedicated firmware operations.

## USB allocation

Three USB functions occupy five USB interface descriptors because each CDC function uses a control and a data interface with an IAD. The device is USB Full-Speed, has one configuration, uses a Pico SDK board-derived unique serial, and gives each function a descriptive string.

| Function | Interface numbers | Interrupt IN | Bulk OUT | Bulk IN |
| --- | --- | --- | --- | --- |
| Master CDC ACM | 0, 1 | `81` | `02` | `82` |
| Tunnel CDC ACM | 2, 3 | `83` | `04` | `84` |
| CMSIS-DAP v2 | 4 | none | `05` | `85` |

Bulk max packet 64 bytes and CDC notification max packet 8 bytes. The ARM target profiles share exclusive SWD pin ownership between CMSIS-DAP v2 and Master. Master also provides explicit JTAG sequences. CMSIS-DAP advertises SWD on the ARM profiles and answers identification when the selected policy leaves CMSIS-DAP disabled. The runtime fixture policy can assign the WCH SWIO backend to Master, the Ardulink Tunnel, or both, with one active owner at a time. Tunnel exposes Ardulink to minichlink, which handles target flash and GDB on the host. The Tunnel DTR state controls the lifetime of that lease. See the [CH32V003 fixture and commands](hardware-testing-runbook.md#ch32v003f4p6-quick-start).

The first-party host debugger uses Master CDC directly. It selects a
transport from the saved fixture, then validates the silicon ID before
opening a device adapter. Adapters define register layouts, memory
regions, flash aliases and geometry, run control, and verified page
programming. The raw-image CLI and loopback GDB server share that
contract. The RP2350 enforces the active fixture and pin lease. The host
owns GDB framing and target-specific flash operations. The GDB server
opens one debugger session per client and releases the lease when the
session ends. [Native driver commands](hardware-testing-runbook.md#first-party-flasher-and-gdb-server)

New target adapters can use the SDK's `startGdbServer` with a client
factory that returns a target and its cleanup callback. Flash regions
describe their erase block size and any alias to a physical address.
An adapter without a page programmer exposes those regions as read-only.
New wire protocols need a firmware transport. A new adapter using an
existing transport runs with the selected fixture on the installed probe.

## Prototype pin policy

Select `PROBE_PROFILE=blackpill-standalone` only without a target harness. For the specified Blue Pill Profile A use `PROBE_PROFILE=blackpill-bluepill-profile-a`; INFO reports the selected profile. The connected profile rejects internal hardware diagnostic IDs 1-68 in the firmware dispatcher, including direct Master requests. ID 0 reads GPIO configuration only. Explicit Master SWD sessions can access and modify target memory; the raw interface is not a target-specific safety policy. Profile metadata is not an electrical interlock.

Profile A maps D0-D10 to PA0-PA10, D11-D14 to PB6-PB9, and D15 to PB0; GP16/17 go to PA13/PA14, GP18/19 to PA15/PB3, and GP22 to NRST. The specified setup connects the probe 3.3 V rail to the Blue Pill 3.3 V rail and shares ground; the target is assumed powered whenever the probe receives USB power, including in BOOTSEL. There are no other external peripherals or independently controlled target supply. Verify wiring, rail voltage, regulator capacity for both boards and any regulator backfeeding constraints before operation. The probe does not monitor voltage or control target power. Independent power cycling is unavailable; NRST is a reset, not a power cycle. Reset must only ever pull low or release, never drive high; the present firmware does not drive reset. GP20-21, GP23-29 remain reserved as documented below.

Application startup and cleanup force output-enable low and disable pulls before switching external pins to SIO inputs. STOP, lease expiry, Master disconnect and requested BOOTSEL entry use cleanup. The STM32 remains powered during application reset and BOOTSEL entry; firmware does not intentionally assert NRST or power cycle it during these transitions. Software cannot guarantee pin behavior while unpowered, in ROM, before startup, or during a reset. RP2350 A2 leakage and the absence of hardware isolation apply even in the connected profile. Confirm wiring, power and voltages manually before any future target operation.

[Profile A2](profile-a-center-carrier.md) is a separate wiring variant with GP11 connected to PB1 instead of PB6. It is loaded over Master VCP on the `blackpill-connected` board policy, not compiled into the probe. That policy supports runtime SWD pin selection, mapped capture, and bounded stimulus only on explicitly permitted outputs with verified receivers. Legacy Profile A motion commands stay disabled. The name is unrelated to the RP2350 A2 silicon stepping. Do not use the original Profile A physical tests with this wiring.

The operator-reported harness has one nominal 470-ohm series resistor on each of its 21 signals (D0-D15, SWDIO, SWCLK, TDI, TDO and NRST). The 3.3 V rail and ground remain direct. These resistors are not isolation, do not eliminate RP2350 A2 input leakage, and do not authorize overlapping drivers. Any driven GPIO experiment must establish both ends as inputs before handing ownership to exactly one driver, verify the receiver is input-only with a known bias, and release the driver before changing direction. Use the lowest drive setting that meets measured receiver thresholds and timing; do not raise drive strength to compensate for an unverified connection. A series resistor and load capacitance can slow edges, but the limit must be measured at the receiver rather than inferred from a firmware delay setting.

| GPIO | Intended use | Prototype policy |
| --- | --- | --- |
| GP0-GP15 | Contiguous D0-D15 | Passive inputs, no pulls; only these accept passive leases |
| GP16-GP19 | DIO/TMS, CLK/TCK, OUT/TDI, IN/TDO/SWO | GP16/17 drive during authorized SWD; GP16/17/18 drive during authorized JTAG and GP19 is input-only |
| GP20-GP22 | Internal I2C SDA/SCL, TARGET_RESET | Reserved, passive inputs |
| GP23-GP25 | Button, LED 1, LED 2 | Reserved; passive unless explicitly configured for onboard use |
| GP26-GP28 | AIN0, AIN1, VTREF | Reserved, passive inputs; no sensing enabled |
| GP29 | Board-dependent | Untouched by application firmware; do not connect |

The application configures passive pins as SIO inputs with pulls disabled; this does not assert their voltage or rule out leakage, external board circuitry or behavior before firmware starts. Prototype external analog outputs, voltage sensing, power switching and isolation are unavailable. A production profile can replace GP23/GP24/GP25 with TARGET_BOOT/TRIGGER_IN/TRIGGER_OUT and use GP29 for a hardware drive-enable path. Before enabling those functions, refine the board policy and implement explicit temporary D0-D15 auxiliary reassignment through the resource manager.

### RP2350 A2 GPIO leakage

[RP2350 datasheet, Appendix D.5.1 (RP2350-E9)](https://datasheets.raspberrypi.com/rp2350/rp2350-datasheet.pdf) describes excess Bank 0 GPIO leakage when the input buffer is enabled, the output is disabled, and the pad voltage is between valid logic levels. The vendor reports a typical source current of about 120 microamps in that condition, not a worst-case limit. A floating or weakly biased node may be held at an intermediate voltage; the internal pull-down may not overcome it. Turning off the input buffer removes the affected input path but prevents digital observation. Disabling pulls and reading back output-enable do not establish high impedance.

Before passive observation on this A2 board, check the target node's bias and drive strength and verify its voltage with and without the probe attached. Use a suitably low-impedance source or an appropriate external buffer for weak, floating, or sensitive nodes. Do not rely on the internal pull-down to establish a safe level. No probe firmware test here measures leakage, loading, isolation, or target voltage.

The resource manager supports atomic batches, exclusive reservations for GPIO drivers and other resources, and overlapping passive GPIO observers. Resource indices for PIO state machines and instruction words are flattened by PIO block. The capture allocator combines Pico SDK PIO/DMA claims with logical instruction, buffer and GPIO reservations and rolls back if the batch cannot be acquired. Bounds for internal slots do not mean SDK-owned IRQs, timers, or DMA are available. Stop, watchdog expiry, DTR loss and unplug release the active lease; stop remains latched across CDC reconnects until explicit recovery or firmware reset. Authorization is permission from the local Master session, not cryptographic authentication. The SWD, JTAG and WCH SWIO debug entry points can open a Cooperative session. Isolated mode remains unavailable. Replay is a separate offline host backend.

External signaling, when implemented, will use fixed 3.3 V logic. Never connect signal-driving outputs to an unpowered or incompatible target. 5 V, high-voltage programming, CAN and RS485 require suitable external circuitry. Software cannot guarantee electrical isolation, including during reset, loss of power or firmware failure. Verify board wiring, voltage and external isolation before any future target operation.

## Extending the instrument

Each PIO/DMA engine lease has a unique logical owner. A lease can reserve one program with up to four state machines on the same PIO block and up to sixteen DMA channels, subject to availability. Independent leases can coexist. Failed requests roll back SDK reservations; release disables all state machines and DMA channels in the group before clearing its claims.

Master release, STOP, recovery, watchdog expiry, Master disconnect and BOOTSEL share one teardown path. It returns external GPIOs to passive mode, stops the capture state machine and cleans up its DMA channel, discards buffered Tunnel data, and clears the timing schedule before resetting session ownership. USB data already submitted to the controller may still drain. A Master STOP command cannot jump ahead of queued requests or a stalled reply; the watchdog and configured board button do not depend on Master TX draining.

Keep PIO/DMA and GPIO transport drivers separate from programming algorithms. Master, CMSIS-DAP and Ardulink must arbitrate the debug pins through the same resource manager. Prioritize SWD and UART once electrical guards are in place, then JTAG, SPI ISP and UPDI. HIL scheduling and acquisition should use one monotonic timebase, distinguish requested and measured timestamps, and report capture overflow, actual achieved sampling rate, and measurement uncertainty. The present monotonic polling loop is not a deterministic HIL scheduler.

Use C99 in portable firmware and C11 at the RP2350 SDK boundary; use modern Node ESM with `// @ts-check` and `"use strict"`. Prefer standard protocols and repeatable tests. Project code is MIT. Dependencies retain their upstream terms; Pico SDK and TinyUSB use BSD-3-Clause and MIT respectively. CMSIS-DAP identification is implemented against public protocol definitions without incorporating Arm or Raspberry Pi Debug Probe source. Review third-party license and notice requirements (including transitive dependencies) before redistributing firmware or incorporating new sources.
