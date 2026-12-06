# Macro Runtime ABI 3: Audit and Design

ABI 3 has offline-tested passive sampled and hardware-counter edge capture. Bounded scheduled output is an offline-only prototype, not enabled in production firmware. A persistent module library and bench configuration work against simulated flash; an experimental physical backend is disabled by default. This is not a claim of physical qualification. The existing [Macro ABI 1 and 2](macro-programs.md) and their safety limitations remain in force. See [bench storage](bench-storage.md) for capacity, interfaces and deployment restrictions.

## ABI 3 Runtime

One trusted native Thumb module is loaded at a time. The executable limit is 65,536 bytes and writable data limit is 16,384 bytes. Upload staging is separate; a malformed or incomplete replacement leaves the installed module intact. The module is not started on load or boot. Native code is privileged, is not sandboxed and cannot be forcibly preempted by a service deadline.

The passive sampled capability supports up to eight named input endpoints; timestamped edge capture supports up to four. A manifest also declares up to eight named parameters and eight named results, with `u32` or `i32` types and inclusive bounds. At start, every endpoint must be bound to a distinct channel; the runtime-pinout profile checks each channel against the active map. All parameter values are checked before capture resources are acquired. The start includes the described manifest's CRC to reject a stale description after replacement; CRC is not authentication.

The size-tagged service table in [module.h](../firmware/macro/module.h) provides parameter lookup, bounded result writes and endpoint level lookup. Endpoint handles are one-based in manifest order. For sampled capture, `MACRO_SAMPLE` is delivered for each endpoint of each captured sample; the sample index is shared across endpoints. Level lookup returns that stored sample, not a live GPIO read. `MACRO_BEGIN`, `MACRO_MESSAGE` and `MACRO_END` have endpoint zero. A run resets initialized and zeroed globals, private data and result values; results initially contain each field's minimum. Poll reports samples or edges processed, while `resultsV3` returns named typed results. The legacy 32-bit mailbox `send` remains available.

For edge capture, set `"capture": "edges"` in the manifest and start with `hz: 1000000`; `samples` and `maxSamples` bound the total number of edge events, not time or events per endpoint. Synchronized PIO state machines deliver an initial `MACRO_SAMPLE` per input, then `MACRO_EDGE` events with the one-based endpoint, new level and `timestamp_us` relative to the common start. Before an endpoint's initial sample, its level service returns false to indicate unavailable data. Events from different FIFOs can be delivered out of timestamp order; compare or sort timestamps, not callback order. The run ends after the requested edge count, or reports stop, timeout or FIFO overflow. The capture holds GPIO observer and PIO resources and releases them on all these paths. It does not configure or drive outputs.

`edgeInfoV3()` reports a derived 4 microsecond counter resolution, a 1 MHz PIO instruction clock, four endpoints and `measuredUncertaintyUs: null`. Uncertainty, synchronization skew and physical minimum detectable pulse width are unmeasured. Changes faster than the sampling loop can be missed without a FIFO overflow. A result that cannot be separated from an acceptance limit using a measured uncertainty is inconclusive; do not infer physical timing or silicon agreement from the emulator.

The scheduled-output prototype is compiled only in the offline test runner, not production builds. Its `"capture": "timed"` manifest declares exactly two named endpoints in input, output order. A simulated Cooperative run uses `startV3({bindings, parameters, durationMs, samples, openDrain})`; `durationMs` is 10 through 10,000 and `samples` bounds input edge events. The input receives `MACRO_EDGE` events with relative timestamps; its level is unavailable until an edge arrives. Output endpoint 2 can be passed to `services->pulse(context, endpoint, at_us, width_us, level)` only during an edge or message callback. It returns queued, invalid, late, busy or denied immediately, and a completed pulse emits `MACRO_OUTPUT_DONE`. The simulated engine releases output on completion, stop, timeout and callback cutoff. Open-drain output only accepts low pulses. The prototype calls the existing mixed GPIO lease, locked receiver verifier, PIO resources, deadline alarm and watchdog, including the 250 microsecond callback budget; the engine's lead-time and pulse-window limits still apply. Production builds neither advertise nor start this service; routed starts are independently denied. The Profile A receiver verifier is target-specific, not a generic electrical authorization. Timing, reset and physical release are unqualified, including the previously observed anomalous stalled-output intervals.

The SDK provides `probe.macros.capabilitiesV3()`, `edgeInfoV3()`, `describeV3()`, `load()`/`replace()`, `startV3()`, `poll()`, `resultsV3(id)` and `stop(id)`. Obtain an Observe lease for passive capture. `capabilitiesV3()` returns the executable and data addresses and service bitmask for the current firmware. Build an ABI 3 module using `firmware/macro/module-v3.ld` and `--defsym,MACRO_BASE=<loadAddress>`, then package it with `node host/tools/pack-macro-v3.mjs ELF OUTPUT LOAD_ADDRESS MANIFEST.json`. The linker places globals at `loadAddress + 81920`; a package linked for another firmware address is rejected. Constructors, dynamic relocation, imports and arbitrary allocated ELF sections are rejected. The separate [sample fixture](../tests/macro_v3_fixture.c), [edge fixture](../tests/macro_v3_edges_fixture.c), [timed fixture](../tests/macro_v3_timed_fixture.c) and [SDK emulator test](../tests/macro_timed_sdk.test.mjs) demonstrate the offline workflow.

The manifest JSON has this shape:

```json
{
  "name": "counter",
  "version": 1,
  "maxSamples": 4096,
  "endpoints": ["first", "second"],
  "parameters": [{"name": "weight", "type": "u32", "min": 0, "max": 10}],
  "results": [{"name": "total", "type": "u32", "min": 0, "max": 100}]
}
```

The [transition counter](../firmware/macro/examples/transition_counter_v3.c) and its [manifest](../firmware/macro/examples/transition_counter_v3.json) migrate the ABI 1 sampled example to two named inputs. Each result counts changes after that input's first sample, weighted by the `weight` parameter. Build and package it for the running firmware's advertised load address:

```sh
arm-none-eabi-gcc -Ifirmware -Os -mcpu=cortex-m33 -mthumb -mfloat-abi=soft \
  -ffreestanding -ffunction-sections -fdata-sections -nostdlib \
  -Wl,-T,firmware/macro/module-v3.ld,--defsym,MACRO_BASE="$base" \
  -o counter.elf firmware/macro/examples/transition_counter_v3.c
node host/tools/pack-macro-v3.mjs counter.elf counter.bin "$base" \
  firmware/macro/examples/transition_counter_v3.json
```

The SDK emulator test compares the ABI 1 and ABI 3 modules on the same simulated four-sample sequence and verifies both ABI 3 endpoints and per-run reset. It also compares one ABI 2 and prototype ABI 3 timed pulse's requested offset and simulated completion. These are functional checks for those cases, not physical sampling, output-release or timing evidence.

The little-endian `MAC3` package has a 64-byte fixed header, 20 bytes per endpoint and 28 bytes per parameter or result, followed by code and initialized data. The fixed header contains ABI and service type at offsets 4 and 6; load address and version at 8 and 12; name at 16; code length, entry offset, initialized length and total writable length at 32, 36, 40 and 44; payload CRC at 48; endpoint, parameter and result counts at 52 through 54; event limit and header length at 56 and 60. Each endpoint descriptor contains a 16-byte name and service type: 1 sampled capture, 2 timestamped edges, or 4 timed output. For header type 4, the input descriptor is type 2 and output descriptor is type 4; otherwise each descriptor matches the header. Each field descriptor contains a 16-byte name, type (1 unsigned, 2 signed), minimum and maximum. Names are 1 to 15 ASCII letters, digits, underscores or hyphens, NUL-padded. Firmware independently validates the complete package before replacement.

The routed Release build with the above runtime has 71,292 bytes `.text`, 2,464 `.rodata`, 5,904 `.data`, 265,508 `.bss` and 272 RAM vector bytes. Its BSS ends at `0x20042724`; after the 2,048-byte minimum heap reservation, 250,076 bytes remain to the end of main SRAM. Heap and stack high-water usage are not measured. These are build-specific linked values, not physical timing or a guarantee of application headroom.

| Core and device | Capability | Offline coverage | Silicon agreement | Measured timing bounds |
| --- | --- | --- | --- | --- |
| Cortex-M33, RP2350 | ABI 3 sampled capture | Native runtime and Thumb emulator with simulated samples | Untested | Unmeasured |
| Cortex-M33, RP2350 | ABI 3 timestamped edges | PIO controller with mocked FIFOs; Thumb emulator with simulated edge events; DIR/STEP and unrelated names | Untested | Unmeasured; counter resolution derived as 4 microseconds |
| Cortex-M33, RP2350 | ABI 3 scheduled output, offline-only prototype | Thumb emulator with simulated timed I/O, conflict, stop, timeout and stalled callbacks; production admission denied | Untested | Unmeasured; no physical release guarantee |

## Measured Firmware

The audit built `blackpill-connected`, Release, 4096 capture words, no persistent store and system watchdog disabled. The baseline was the existing `build/profile-a2-probe` ELF with the same named options; it was built earlier, so toolchain and source identity have not been independently established as identical. The candidate was built from this checkpoint. Values are linked bytes, not measured runtime peaks.

| Region | Baseline | Candidate |
| --- | ---: | ---: |
| `.text` | 58,972 | 65,756 |
| `.rodata` | 2,232 | 2,368 |
| `.data` | 5,904 | 5,904 |
| `.bss` | 87,892 | 92,068 |
| RAM vectors | 272 | 272 |

Candidate flash occupies `0x10000000` through `0x10012164` exclusive, including RAM initializers and the end block. Its linker map defines 512 KiB main RAM at `0x20000000` and two 4 KiB scratch banks at `0x20080000` and `0x20081000`. Main RAM through the end of BSS, including alignment, occupies 98,724 bytes. The linker then reserves a minimum 2,048-byte heap, leaving 423,516 bytes to the end of main RAM. The heap can grow into that remainder. Each scratch bank contains a 2,048-byte stack reservation; actual stack high-water and dynamic heap usage are unmeasured. These numbers do not establish an available runtime allocation budget.

The candidate map attributes 34,720 bytes to the legacy CNC runner, 16,552 bytes to finite capture including 16,384 sample bytes, 16,384 bytes to internal diagnostic scratch, 4,176 bytes to Macro upload staging, and 4,096 bytes to the executable image. These coexist in the linked image even where runtime-profile commands are disabled. They are inventory, not validated savings: remove or share them only after migration parity and ownership are tested. The sample stream also reserves 1,024 bytes. Profile A and persistence-enabled builds have different footprints.

The ABI 3 implementation reserves a 65,536-byte executable plus 16,384 bytes for the active initialized-data image, a separate 16,384-byte writable region, and a staging buffer for a maximum-sized header, executable and initialized data. The old executable is retained until validation and commit. These buffers are static; stack and dynamic heap usage remain unmeasured.

## Flash Ownership

The board configuration exposes 2 MiB, although the documented physical probe has operator-confirmed 4 MiB. The linker now limits the application to below `0x100db000`; the legacy store has two 8 KiB generations at `0x101fc000` through `0x10200000` exclusive. It stores one package of at most 4,176 bytes, not a module library. The separate bench library layout and its default-off physical backend are described in [bench storage](bench-storage.md). The guarded installers enforce the current application limit and preserve touched sector contents; raw flash tools do not enforce that policy.

The sector at `0x103ff000` contains unexplained data and must not be erased, programmed or allocated. The rest of the upper flash is not established to be free merely because the linker does not use it. A 512 KiB logical library and 32 KiB logical configuration are targets, not reserved capacity. Atomic updates, metadata, spare sectors and garbage collection require additional physical capacity. Before assigning any range, establish ownership and geometry, verify a full backup and recovery path, account for existing generations and upgrades, and obtain authorization for any physical write. Unknown data is preserved.

## Current Resources And Boundaries

| Operation | Current resources and limitations |
| --- | --- |
| ABI 1 passive capture | One PIO state machine, its program words, one DMA channel and the shared finite buffer. Unpacked capture claims GPIO observers 0 through 15, even for one selected endpoint; the sample result is masked. Runtime-pinout admission checks the selected endpoint. |
| Continuous capture | One PIO state machine, program words, two DMA channels, shared buffer ownership and GPIO observers for the capture width. Overflow is detected, not a loss count. |
| ABI 2 scheduled I/O | Two PIO state machines and programs, mixed GPIO lease, a hardware alarm and watchdog integration. Runtime-pinout starts are denied. Its routed verifier checks the cooperative SWD lease, configured output route, STM32F103 identity, flash lock, GPIO lock and digital-input mode. This is not a generic receiver verifier. |
| Stimulus | PIO, DMA, GPIO lease and watchdog; runtime routes use the routed receiver verifier. |
| Motion and CNC | Legacy commands remain disabled on the runtime-routed profile. The motion backend still uses Profile A receiver verification. CNC has fixed GPIO mappings and workload-specific timing policy; neither is an ABI 3 service. |

PIO, DMA, program words and GPIO claims can fail due to concurrent owners; budgets cannot be inferred just from the chip's nominal peripheral counts. The timed cutoff alarm is claimed separately from the resource manager, so a future unified budget must account for it explicitly. Release and interrupt/reset behavior require independent physical qualification. Existing evidence includes anomalous delayed low intervals in stalled timed trials; simulation cannot resolve their cause.

## Remaining ABI Boundary

The following requirements include both implemented passive behavior and work that remains:

1. A versioned package describes identity, executable and initialized-data lengths, zeroed private-data length, entry point, requested services, named logical endpoints, typed parameter schema and explicit resource limits. Validate all lengths, arithmetic, offsets, endpoint uniqueness and feature versions before committing. Integrity checks detect corruption; they do not authenticate or sandbox code.
2. One inactive executable is atomically replaced after complete upload and validation. Start is explicit. Bind logical endpoint names and validate structured parameter types, ranges and required fields before resource acquisition. Per-run writable data is initialized from its image and zeroed storage; stop, failure and a subsequent run do not inherit mutable state unless a future explicit service defines it.
3. Give modules a versioned, size-tagged service table rather than fixed physical pins. Services own admission, resource claims, bounded queues, overflow reporting and cleanup. Resolve board restrictions and target receiver authorization at start; pinout data alone is not electrical authorization. Unknown targets or unsupported receiver verification must fail closed for active drive.
4. Describe execution, data, queue, PIO, DMA, timer and pin budgets up front and reject unavailable combinations without partial activation. Release on completion, stop, timeout and fault whenever firmware regains control. Report timestamp resolution, measured uncertainty and overflow behavior; an acceptance limit intersecting the uncertainty interval is inconclusive.
5. Native modules run with firmware privilege. Service deadlines, watchdogs and logical capabilities are not a sandbox, and cannot guarantee preemption of code that disables interrupts, changes hardware or stalls. Do not promise fail-passive reset behavior without independent evidence. On boot configure external outputs passive and never automatically start saved modules.
6. Store multiple separately identified module records and versioned target, fixture and calibration records with checksummed, generation-based atomic commits. Validate records before use, reject incompatible versions or addresses, define explicit deletion and recovery, and preserve the previous committed state on interrupted writes or garbage collection. Do not imply CRC is authentication. Decide relocation or stable-address policy before promising persistence across firmware updates.
7. Migrate capture, stimulus, motion and qualification workloads only after equivalent behavior and safety tests exist. Application-specific signal names, motor models and acceptance thresholds belong in workloads or configuration, not reusable service interfaces.

Host tooling must validate the same schemas and expose inspection, explicit binding and start, and recoverable configuration and module management. Emulator and native tests should exercise malformed packages, resource conflicts, lifecycle, interrupted writes and legacy parity; physical timing, electrical isolation, reset behavior and flash ownership remain separate evidence requirements.

## Audit Reproduction

Configure the candidate with the repository's Pico SDK environment and build without connecting hardware:

```sh
cmake -S . -B build/macro-abi3-audit -G Ninja -DCMAKE_BUILD_TYPE=Release \
  -DPROBE_PROFILE=blackpill-connected -DPROBE_BUILD_ID=carrier-runtime-pinout \
  -DPROBE_MACRO_STORE_SERIAL= -DPROBE_SYSTEM_WATCHDOG=OFF
cmake --build build/macro-abi3-audit --target cortex_probe
arm-none-eabi-size -A build/macro-abi3-audit/cortex_probe.elf
arm-none-eabi-nm -S --size-sort --radix=d build/macro-abi3-audit/cortex_probe.elf
```

The linker produces `build/macro-abi3-audit/cortex_probe.elf.map`. No flash write or physical experiment is part of this audit.