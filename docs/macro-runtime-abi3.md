# Macro Runtime ABI 3: Audit and Design

This is a design and offline audit, not an implemented ABI 3 or a claim of physical qualification. The existing [Macro ABI 1 and 2](macro-programs.md) and their safety limitations remain in force.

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

As a sizing exercise, two 64 KiB image buffers plus 16 KiB private data occupy 147,456 bytes. Replacing the present 8,272 image and staging bytes would add at least 139,184 bytes before package metadata, service state, alignment, stack growth and other costs. No such allocation is implemented or qualified. Atomic replacement needs the old executable intact until validation and commit; a single overwrite buffer does not satisfy this requirement.

## Flash Ownership

The board configuration and linker expose 2 MiB, although the documented physical probe has operator-confirmed 4 MiB. The linker limits the application to below `0x101fc000`; the experimental store has two 8 KiB generations at `0x101fc000` through `0x10200000` exclusive. It stores one package of at most 4,176 bytes, not a module library. Store support is disabled by default, serial-gated when enabled, and silicon qualification is pending. The installer validates application UF2 erase sectors against that limit and preserves touched sector contents; raw flash tools do not enforce that policy.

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

## Proposed ABI Boundary

The following are design requirements, not available capabilities:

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