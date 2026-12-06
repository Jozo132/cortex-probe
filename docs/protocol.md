# Master protocol, version 1

CDC ACM port A is binary only. Assert DTR and send `COBS(raw) || 00`. The raw layout is `version:u8 flags:u8 command:u16 request_id:u32 payload_size:u32 payload CRC:u32`; multibyte values use little-endian serialization. Maximum payload is 1024 bytes, maximum raw packet 1040 bytes, and the receiver allows up to 1045 encoded bytes plus delimiter. CRC-32/ISO-HDLC covers header and payload only (`poly=04C11DB7`, reflected polynomial `EDB88320`, `init=FFFFFFFF`, reflected input/output, `xorout=FFFFFFFF`, check `CBF43926` for ASCII `123456789`). CRC detects accidental corruption, not authenticity.

Requests use flags `0x00` and a nonzero ID. Responses echo command and ID with flags `0x01`; errors use `0x03` and a little-endian `u16` status: `1` invalid, `2` incompatible version, `3` unsupported, `4` denied, `5` conflict. Events use flags `0x04`, ID zero, and command `0x00F0`. Reserved flags must not be used. Empty delimiters are ignored. Invalid COBS, oversized frames, bad length and bad CRC are discarded through the delimiter and counted, without a response. Do not reuse IDs while requests may still be outstanding. The SDK permits 16 pending requests plus a slot for stop; firmware executes valid requests in arrival order with a single bounded outgoing frame. USB CDC backpressure applies when a response cannot drain. Read continuously while sending; STOP travels in the same FIFO and cannot bypass a stalled host or bytes already queued. The button and watchdog do not depend on Master TX draining.

The negotiation envelope currently uses version 1. Send `NEGOTIATE` before other requests. New commands and optional JSON fields can be added without changing existing layouts; incompatible envelopes require a new version. Hosts must tolerate unknown optional capability fields and events. Unsupported commands must not be retried automatically. Host timeouts and cancellation stop waiting, not an already transmitted operation; disconnect, release, or stop is required to revoke a lease. Chunked bulk sessions and operation-level cancellation are reserved, not implemented. `ECHO` can check transfers in bounded chunks with per-frame CRC, but is not a bulk-transfer session.

| ID | Name | Request | Successful reply |
| --- | --- | --- | --- |
| `0001` | INFO | empty | UTF-8 JSON identity, including `buildId` for deployment verification |
| `0002` | CAPABILITIES | empty | UTF-8 JSON capabilities and control configuration |
| `0003` | SELF_TEST | empty | empty; starts an asynchronous onboard LED pattern if enabled |
| `0004` | DIAGNOSTICS | empty | `bad_frames:u32 requests:u32 stops:u32 expiries:u32 mode:u8 loopback:u8 stopped:u8` |
| `0005` | ECHO | arbitrary bytes | exact request payload |
| `0006` | NEGOTIATE | `min_version:u8 max_version:u8` | `version:u8 max_payload:u16` |
| `0007` | INTERNAL_TEST | test ID `u8` | `result:u8 detail:u32`; rejected while stopped |
| `0008` | PLATFORM_REPORT | empty | seven `u32`: sys Hz, peripheral Hz, USB Hz, SRAM capacity bytes, initialized/zeroed section span bytes, SDK DMA claim mask, SDK PIO SM claim mask |
| `0009` | CPU_ACTIVITY | empty | `timestamp_us:u64 core0_service_us:u32 core1_service_us:u32`; cumulative, modulo $2^{32}$ |
| `00F0` | EVENT | device only | `kind:u8 timestamp_us:u64` (1 short press, 2 stop, 3 expiry) |
| `0100` | GPIO_INPUT | index `u8` in 0-15 | empty; reserves passive ownership, does not sample the pin |
| `0101` | GPIO_STATUS | GPIO `u8` in 0-28 | `function:u8 flags:u8 driver:u8 observers:u32` |
| `0400` | SWD_BEGIN | `watchdog_ms:u32 [half_period_us:u32]` | empty; connected Profile A only, claims GP16/17 and debug resources; optional half-period 1-50 us, default 2 us |
| `0401` | SWD_SELECT | empty | `result:u8 value:u32`; switches JTAG-to-SWD and resets the SWD line |
| `0402` | SWD_TRANSFER | `ap:u8 read:u8 address:u8 value:u32` | `result:u8 value:u32`; one DP/AP transaction, up to three WAIT attempts |
| `0403` | SWD_STATS | empty | eight `u32` attempt counters in SWD result-code order; reset on session open |
| `0404` | SWD_BATCH | `count:u8` then 1-16 SWD_TRANSFER payloads | `completed:u8` then completed `result:u8 value:u32` pairs; stops at first failure |
| `0500` | TIMING_START | 1-16 increasing `offset_us:u32` values in 0-1000000 | empty; schedules internal ticks with a 1000 us lead |
| `0501` | TIMING_READ | empty | `total:u8 completed:u8` followed by `completed` pairs of `scheduled_us:u64 serviced_us:u64` |
| `0502` | TIMING_CANCEL | empty | empty; discards the internal schedule and results |
| `0600` | CAPTURE_START | `hz:u32 total:u16 mask:u16 mode:u8 pin:u8 [width:u8]` | empty; arms one finite acquisition |
| `0601` | CAPTURE_STATUS | empty | `state:u8 total:u16 sys_hz:u32 divider_256:u32 armed_us:u64` |
| `0602` | CAPTURE_READ | `offset:u16 count:u16` | `count` masked `u16` samples |
| `0603` | CAPTURE_CANCEL | empty | empty; disarms and discards results |
| `0604` | CAPTURE_PACKED_READ | `word_offset:u16 word_count:u16` | little-endian packed `u32` words |
| `0605` | CAPTURE_LIMITS | empty | `capacity_words:u16 current_width:u8` (zero width for legacy or idle) |
| `0606` | CAPTURE_RLE_READ | `sample_offset:u16 max_runs:u16` | `next_offset:u16` followed by `length:u16 value:u16` pairs |
| `0700` | LOOPBACK | enabled `u8`, 0 or 1 | empty; affects only Tunnel CDC traffic |
| `0800` | AUTHORIZE | `mode:u8 watchdog_ms:u32` | empty; only Observe and 250-30000 ms accepted |
| `0801` | KEEPALIVE | empty | empty; renews active Observe or SWD deadline |
| `0802` | RELEASE | empty | empty; clears leases without clearing stop |
| `0803` | STOP | empty | empty; latches emergency stop and releases leases |
| `0804` | RECOVER | empty | empty; clears stop and returns to inactive state |
| `0A00` | ENTER_ROM_BOOTSEL | exact ASCII `BOOTSEL` (7 bytes, no terminator) | empty; acknowledges an impending USB disconnect |

Modes: `0` inactive/Replay, `1` Observe, `2` Cooperative, `3` Isolated. Only explicit keepalive or Observe reauthorization renews the lease. The SWD command opens Cooperative mode; generic authorization still accepts only Observe. Events are best-effort, with one latest timestamp per kind; they may be coalesced or dropped on disconnect. The timestamps use the probe's boot-relative monotonic microsecond counter, not a calibrated measurement of a physical edge. `DIAGNOSTICS` includes its own invocation in `requests`.

SWD is a raw target debug interface and can modify target memory, including flash control registers. It is not a target-specific safety policy. It requires independently confirmed Profile A SWD wiring and a compatible powered target; there is no voltage sensing or isolation. SWD result codes are `0` OK, `1` WAIT, `2` FAULT, `3` bad ACK, `4` parity error, `5` I/O error, `6` invalid, and `7` denied. AP reads are posted: the host must read DP RDBUFF to obtain the value. Each transfer releases SWDIO and SWCLK to inputs. Release, disconnect, expiry, STOP and BOOTSEL release ownership; a transfer already in progress completes before foreground teardown. NRST is not driven by these commands. Physical timing and electrical behavior remain unverified until tested on hardware.

Timing commands require Observe. Timing results measure foreground polling lateness on the same monotonic counter, not electrical or independently calibrated accuracy. Multiple overdue ticks can share one serviced timestamp. No external operation executes, and release, expiry, disconnect or STOP discards the schedule and observations.

GPIO status flags in bit order: sampled level, output enable to pad, pull-up, pull-down, input enabled, pad isolation, and pad output disable. GP29 is inaccessible. Register readback is not a measurement of pad impedance or external voltage.

Runtime pinout (`runtimePinout` capability): `0x0120` replaces the map and `0x0121` returns it (empty response when unset). The 64-byte map contains a zero-padded 32-byte lowercase ASCII name (`a-z`, `0-9`, `-`) and 16 little-endian 16-bit target pad IDs in GP0-GP15 order. Zero means unmapped. At least one channel must be mapped and nonzero IDs must be unique. Replacement is allowed only when idle, not stopped or DAP-owned; rejection leaves the previous map intact. The map is RAM-only, survives Master reconnect, and is cleared by firmware reset. `system.setPinout` and `system.getPinout` expose these commands in the host SDK.

On `blackpill-connected`, GPIO input leases, capture masks and capture triggers must use mapped pins. The host catalogue resolves package and alternate-function compatibility. The probe validates the uploaded map structure and enforces the map; it cannot verify the soldered wiring or physical package from the upload.

Runtime routes (`routedStimulus` capability): `0x0122` sets and `0x0123` reads `[SWDIO, SWCLK, output mask (u16 LE)]`. The defaults are GP16, GP17, and zero outputs. Set is idle-only. The SWD pins must be distinct and in GP0-GP17, outside the data map. Master SWD and CMSIS-DAP SWD use the same selected pair and release both pins when their lease ends. JTAG and reset remain on their board pins. Replace the data map before moving SWD onto a formerly mapped GPIO; every successful data map upload clears the output mask.

The output mask must be a subset of the data map. The current output verifier supports STM32F103 LQFP48 PA/PB data pins: it resolves declared package positions, then checks the connected STM32 family ID, flash lock, and each receiver's GPIO lock and digital input mode over an active Master SWD session before arming bounded stimulus. This is not package autodetection. Other targets can use runtime capture and SWD, but must not use this output verifier. The generic policy does not expose the legacy motion commands. The SDK methods are `system.setPinoutRoutes` and `system.getPinoutRoutes`.

For CPU activity, subtract two service counters modulo $2^{32}$ and divide by the elapsed probe timestamp. The result is instrumented service duty, not total CPU utilization. Core 0 counts ready TinyUSB, Master, Tunnel, and DAP foreground service sections; core 1 counts its diagnostic worker handler between wake and returning to wait. Empty polls and uninstrumented work are excluded. Interrupt time is included only when it falls within a measured section. Timer granularity is one microsecond, so individual short handlers may round to zero. Counter reads are not a simultaneous cross-core snapshot. Capture PIO and DMA run independently and do not count as CPU time.

Internal test result codes are `0` pass, `1` fail, `2` resource busy, `3` timeout, and `4` protected (SDK-owned alarm skipped, only IDs `59`-`66`). IDs `0`-`8` are GPIO register state, SRAM scratch integrity, PIO execution and RX FIFO, DMA chaining and raw flags, default timer alarm IRQ, PWM counting, UART0 loopback, SPI0 loopback, and I2C0 configuration. IDs `9`-`20` test individual PIO state machines, `21`-`36` individual DMA channels and IRQ delivery, `37`-`38` repeat the default timer check, `39`-`41` test full PIO instruction memory, `42` tests the core-to-core handshake, `43`-`54` test individual PWM slices, `55`-`57` test UART1/SPI1/I2C1, and `58` tests allocator exhaustion and recovery. IDs `59`-`66` address timers 0 and 1, alarms 0 through 3 in each. Alarm and multicore timing details are in microseconds. No test changes GPIO muxes to a peripheral function; I2C configuration checks generate no bus traffic.

Internal test `67` verifies grouped PIO/DMA allocations, conflict rollback, and independent teardown. On success its detail is the number of verified transfers (three).

Internal test `68` fills the instruction memories of all three PIO blocks, checks that a grouped allocation fails without leaking DMA claims, and verifies allocation succeeds after one block is freed. On success its detail is the number of exhausted blocks (three).

Capture requires Observe, accepts 10 kHz to 20 MHz, 1-4096 samples and a nonzero mask; bit zero maps to D0. Modes: `0` immediate, `1` rising edge, `2` falling edge, `3` internal constant 21, `4` internal forced FIFO stall (at least five samples), `5` internal countdown from `total - 1` to zero. Only edge modes accept a pin from 0 to 15; use zero otherwise. State values are `0` idle, `1` running, `2` done, `3` overflow, `4` timed out. The deadline is 1.5 s from software arming, not from the trigger edge. The nominal sample rate is `sys_hz * 256 / (2 * divider_256)`; `armed_us` is not a hardware trigger timestamp. Read at most 128 samples per request, only in the done state. Cancel, lease release, expiry, disconnect or STOP discards the acquisition and its data.

When `packedCapture` is advertised, append `width` to select a 1, 2, 4, 8 or 16-channel window starting at D0. The nonzero mask may select any subset of that window. PIO still samples and reserves the full window; unselected bits are zero in all read formats and do not reduce storage. The limit is the smaller of 65,535 and `capacity_words * (32 / width)` samples. Mode 4 is legacy only. An edge trigger can use a D0-D15 channel outside the captured width. Packed acquisition fills the final DMA word with extra samples; `0604` zeros the unused high bits. Samples are ordered from least to most significant bits in each word. Read up to 64 words per request, or use `0602` to read unpacked samples. The packed deadline adds the nominal padded capture duration to the legacy deadline. Packed mode 5 starts its countdown at the padded sample count minus one and returns only the requested prefix.

When `captureRle` is advertised, `0606` reads from a completed capture in either layout. Request 1-64 runs starting before the sample count. Each response covers at most 1,024 samples and advances `next_offset` by the sum of the run lengths. Resume at `next_offset` until it equals the capture count; a run can cross a response boundary. Use packed binary instead for signals that change frequently enough to make RLE larger.

When `asyncStimulus` is advertised, `0610` starts one asynchronous job. Its payload is `u16 mask, u16 repeat, {u16 value, u16 dwell_us}[]`; its reply is a nonzero `u32 job_id`. All integers are little-endian. The mask must be a nonzero subset of the cooperative GPIO lease, and values cannot set bits outside it. Dwell is 40-2,000 us per event, with at most 64 events and 8,000 us after expansion. Every event uses the same output mask. Start requires passive probe inputs and fresh SWD verification of hardware-locked target inputs.

`0611` queries status and `0612` cancels. Both take `u32 job_id` and return `u16 running, u16 result`. Result is zero while running and on success; cancellation reports `4` and an execution or cleanup conflict reports `5`. A completed job remains queryable until superseded; canceling an already completed job returns its recorded result. Master event `00f0` kind `4` carries `u8 kind, u64 timestamp_us, u32 job_id, u16 result`. The event timestamp is from software service, not a hardware edge timestamp. The shared SDK exposes `probe.stimulus` and emits `stimulusComplete`.

Finite capture, read-only diagnostics, local SWD counters, keepalive, and safety release/stop remain available during the job. SWD bus transfers, DAP service, lease changes, and BOOTSEL are fenced. Release, STOP, disconnect and cooperative lease expiry cancel the job before releasing resources. The unchanged `0105` command still waits for completion. The 20 ms watchdog is a fallback, not a measured bound on electrical release.

Command blocks: `00xx` system, `01xx` GPIO, `02xx` analog, `03xx` programming, `04xx` debug, `05xx` HIL, `06xx` analyzer, `07xx` Tunnel, `08xx` safety/resources, `09xx` power, `0Axx` firmware update. Unimplemented commands are rejected.

`ENTER_ROM_BOOTSEL` is an explicit local Master operation, including while stopped. The firmware releases leases, discards internal timing and Tunnel data, and returns external pins to the passive policy. It pauses Master dispatch until the acknowledgement finishes transmitting. If the acknowledgement does not complete within two seconds, or Master disconnects before transmission completes, the firmware cancels the handoff but does not restore released leases. After acknowledgement, look for RP2350 ROM USB (`2e8a:000f`), not another Master response. The application does not implement its own flash writer or accept image data through this command.