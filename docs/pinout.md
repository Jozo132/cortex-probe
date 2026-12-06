# Optional pinout tools

Pinout lookup is host-only. Firmware, WASM, and the standard host SDK do not fetch or bundle MCU catalogue data. The browser pinout editor and the generated MCU catalogue are independently pinned Git submodules. The headless resolver uses the editor's runtime JSON format without importing its browser solver or requiring npm dependencies.

## Offline lookup

Populate the catalogue once from the repository root:

```sh
git submodule update --init tools/mcu_data_generated
```

The parent gitlink selects the exact catalogue revision. Once checked out, this command is entirely offline and needs only Node.js:

```sh
node host/tools/pinout.mjs \
  --target host/targets/stm32f103c8t6.json \
  --fixture targets/stm32f103c8/sram-agent/carrier-fixture.json
```

For other lookups use repeated `--signal NAME` flags instead of `--fixture`; optionally constrain register fields with `--configuration '{"AFIO.MAPR.TIM1_REMAP":1}'`. The target descriptor supplies the catalogue vendor, die, exact device, and package. `--catalogue DIR` overrides the default local `tools/mcu_data_generated/data` directory with another runtime snapshot of the same format. No rebuild is needed; record the supplied snapshot's revision separately when using an override.

The optional Node export `cortex-probe/pinout` provides `resolveTargetPinout(target, { catalogue, signals, configuration })`, `resolveTimerFixture(target, fixture, { catalogue })`, and `resolvePinout(document, request)` for callers loading the source JSON themselves. Each complete signal assignment uses distinct physical pins and agrees on every shared register field, including explicitly required zero values. All complete assignments are returned. Only STM32F1 schema-v2 documents are supported; absent files, packages, bonded routes, and incompatible combinations are reported separately from unsupported vendors, families, or schemas. A catalogue omission does not prove a route is absent from silicon.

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

The HTTPS override applies only to that checkout command and the `crinq` namespace; no SSH key or global Git change is needed. The `pinout` CI job checks the local catalogue and fixture, runs the published editor's self-contained datasource, matcher and schema-v2 tests, and builds its browser bundle. The full upstream suite also expects vendor XML under `test/all`, which the public pin does not include.