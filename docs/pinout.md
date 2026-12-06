# Optional pinout tools

Pinout lookup is host-only. Firmware, WASM, and the standard host SDK do not fetch or bundle MCU catalogue data. The pinout editor and generated MCU catalogue are independently pinned Git submodules. The editor pin currently points to the fork hosting upstream PR #1; it can return to upstream after the PR is merged and reachable there. The host re-exports its generated, dependency-free ESM resolver instead of maintaining a second solver.

## Offline lookup

Populate the catalogue once from the repository root:

```sh
git submodule update --init tools/pinout_tool tools/mcu_data_generated
```

The parent gitlink selects the exact catalogue revision. Once checked out, this command is entirely offline and needs only Node.js:

```sh
node host/tools/pinout.mjs \
  --target host/targets/stm32f103c8t6.json \
  --fixture targets/stm32f103c8/sram-agent/carrier-fixture.json
```

For other lookups use repeated `--signal NAME` flags instead of `--fixture`; optionally constrain register fields with `--configuration '{"AFIO.MAPR.TIM1_REMAP":1}'`. The target descriptor supplies a catalogue vendor and die under `pinout` and an exact device and package under `silicon`. These fields are not restricted to the F103 target descriptor. `--catalogue DIR` overrides the default local `tools/mcu_data_generated/data` directory with another runtime snapshot of the same format. No rebuild is needed; record the supplied snapshot's revision separately when using an override.

The optional Node export `cortex-probe/pinout` provides `normalizePinout`, `resolvePinout`, `resolveTargetPinout` and `resolveTimerFixture`. Schema-v1 and v2 routes are normalized without a family allowlist. Assignments use distinct physical positions and logical pads, and agree on every explicitly stated shared field, including zero. AF, analog and other route metadata are preserved. Schema v1 lacks v2's explicit remap, swap and analog requirements; missing requirements are unknown, not proof of their absence. No vendor-specific GPIO mode or switch settings are inferred.

Enumeration defaults to 1,000 solutions and 100,000 search nodes. SDK options `maxSolutions` and `maxSearchNodes`, or CLI `--max-solutions` and `--max-search-nodes`, set positive integer limits. `truncated` means more solutions exist; `search-limit` means the node limit was exceeded. Fixture matching reports `search-limit` rather than a mismatch when enumeration was truncated. Missing data, unsupported schema or malformed routes, absent bonded signals, and incompatible combinations have separate error codes.

## Catalogue coverage and limits

`node host/tools/pinout-sweep.mjs` audits every indexed package, tries one bonded signal per package, and reports route modes, malformed data and register fields not found in representative IP files. At catalogue revision `755fc4c30b4e5e00201ce7463967cc41878dbb83`, 2,646 of 2,647 packages across 1,649 devices accepted this limited query. The 25 STM32 families are C0, C5, F0, F1, F2, F3, F4, F7, G0, G4, H5, H7, L0, L1, L4, L5, MP1, N6, U0, U3, U5, WB0, WB, WBA and WL; RP2350 also passed. RP2040 is rejected because GPIO26 contains `af: -1`, an invalid AF value; its other routes are not certified by the sweep. F1 has 138 per-device field references absent from representative IP files; these may include documented sub-line-specific fields and need separate verification. The sweep does not prove that register fields exist on a particular device or that arbitrary combinations resolve.

The catalogue explicitly does not encode all peripheral operating modes, SYSCFG pad remaps or EXTI selection. H7 companion-pad entries can require analog-switch state that is not described by `requires`; L4 analog switch configuration and RP pad isolation likewise need device-specific handling. AF and analog markers are not complete register programs. Unknown electrical properties, wiring, route omissions and peripheral interactions require independent review. A catalogue result is not a silicon, emulator, electrical-safety or fixture qualification.

The software regression suite covers representative F0/F3/F4/F7 AFs, C0/G0/G4 swaps, H7 companion analog routes, L4/U5 and RP2350, plus synthetic shared-pad, schema-v1, zero-field and bounded-search cases. Emulator-validated and physically observed behavior remains limited to the separately documented device and workload evidence; these tests add no hardware qualification. Emulator device profiles could consume normalized routes in an offline generation or validation step, especially the duplicated F103 timer and UART tables, but must retain explicit clock, mode and device-quirk modeling. No catalogue loading belongs in the execution path, and replacing these tables requires independent behavioral regression and silicon evidence.

## Profile A example

| Fixture signal | TIM1 output | Pad | LQFP48 pin | Physical probe GPIO |
| --- | --- | --- | --- | --- |
| U_H | CH1 | PA8 | 29 | GP8 |
| U_L | CH1N | PA7 | 17 | GP7 |
| V_H | CH2 | PA9 | 30 | GP9 |
| V_L | CH2N | PB0 | 18 | GP15 |
| W_H | CH3 | PA10 | 31 | GP10 |
| W_L | CH3N | PB1 | 19 | Unwired |

The six pads above share `AFIO.MAPR.TIM1_REMAP = 1` (partial remap). The catalogue describes package capability; the fixture supplies the physical connections. Profile A GP11 connects to PB6, not PB1. The virtual forward harness substitutes GP11 to PB1; that does not imply a physical connection or silicon timing qualification. For measured coverage and limits, see [the Profile A carrier notes](profile-a-center-carrier.md).

`node --test host/tools/pinout-catalogue.check.mjs` cross-checks the catalogue and fixture against the independent [Profile A GPIO/AF matrix](../host/targets/profile-a-gpio-af-matrix.json). The [GPIO/AF campaign](profile-a-gpio-af-20261205.md) corroborates default-remap CH1/CH2/CH3 on PA8/PA9/PA10 and partial-remap CH1N/CH2N on PA7/PB0. The [forward carrier campaign](profile-a-carrier-bench-20261206.md) observed those five pads together with partial remap. PB1 was not observed; the default-remap complementary pads PB13/PB14/PB15 also have no coverage on this harness. No reverse silicon carrier run was performed. At 20 kHz, two short center-aligned trials passed the edge comparison, but long-vector timing disagreed and 125 ns and 250 ns dead time remained inconclusive. A mapping match does not change those timing verdicts.

## Browser editor and CI

The unmodified upstream editor keeps its normal Vite and Data Manager workflow. Its browser solver does not enforce shared register requirements and does not offer nonzero-remap routes. Use the headless resolver for those lookups.

```sh
git submodule update --init tools/pinout_tool tools/mcu_data_generated
git -C tools/pinout_tool -c url.https://github.com/crinq/.insteadOf=git@github.com:crinq/ submodule update --init ts_lib
node scripts/ci.cjs pinout
npm --prefix tools/pinout_tool run dev
```

The HTTPS override applies only to that checkout command and the `crinq` namespace; no SSH key or global Git change is needed. The `pinout` CI job audits the local catalogue and fixture, runs the headless resolver plus the editor's self-contained datasource, matcher and schema-v2 tests, and builds its browser bundle. The full upstream suite also expects external XML, IOC and catalogue fixtures that the public pin does not include.