# Hardware calibration coverage

The [README tables](../README.md#hardware-coverage) show implementation coverage across ARMv5TE, Cortex-M, MCS-51, RISC-V and Xtensa. The [generated probe report](probe-coverage-report.md) lists offline scope and archived hardware evidence for each target, with an operation matrix for native debugging. Follow the [target qualification workflow](hardware-testing-runbook.md#qualify-a-new-target-or-architecture) when adding a target, architecture or transport.

## Updating the README today

Use Node 22 from the Cortex-probe root. Initialize the pinned emulator before rendering. The generator reads the inventory directly from the staged submodule revision. Stage the new pin before regenerating when updating the emulator.

```sh
git submodule update --init tools/cortex-emu
node scripts/coverage.cjs --write
node --test scripts/coverage.test.cjs
node scripts/coverage.cjs --check
```

Run `node scripts/coverage.cjs --watch` during development. It refreshes the README and probe report on startup and watches the campaign summaries, native debug evidence records, Git index and outputs. Inventory changes take effect when the new submodule pin is staged. Stop it with Ctrl+C. Commit the generated reports with their inputs. CI checks freshness on pushes and pull requests.

Only the content between the two hardware-coverage comments is generated. Missing, reversed or duplicate markers fail validation. Leave the curated Profile A explanation below the end marker. The generator reads the following sources.

| Source | Unit and interpretation |
| --- | --- |
| `tools/cortex-emu/coverage/unified-support-matrix.json` | One device table covers all architectures. Native C and WASM link to their respective offline test scopes. Silicon agreement links to physical observations. Peripheral and AF numerators count implemented or verified entries. Peripheral gaps count applicable entries with partial or missing implementation. A dash indicates missing coverage data. |
| `tools/cortex-emu/coverage/mcu-matrix.json` | The expandable Cortex-M peripheral view counts entries with the exact verified label. |
| [Profile A summary](../evidence/stm32f103/profile-a-gpio-af-summary-20261205.json) | Historical campaign rows retain their original units, emulator revision and test conditions. The adapter handles this file’s schema. New campaign formats need a reviewed adapter. |
| [MM32 silicon signatures](../host/tests/mm32-silicon.json) and [campaign notes](mm32-sweep.md) | Check replay case names against the known campaign. Physical measurements and limits live in the campaign notes. |
| [CH32V003 probe summary](../evidence/ch32v003/probe-coverage.json), [bench report](../evidence/ch32v003/probe-calibration.md) and pinned `tools/cortex-emu/coverage/unified-support-matrix.json` | Native WCH transport and passive capture observations, emulator replay agreement, and measured timing differences. Transport pairs and SPI frames retain their own denominators. |
| [Native debug evidence](../evidence/probe-qualification.json) | Links each interface and protocol path to its offline tests and each bench outcome to its recorded target, fixture, and operation. |

ARMv5TE counts CPU capability groups, peripheral blocks and individual package signal routes. A virtual UART route exercises the mux and endpoint in the emulator. Physical pin ownership follows the bench fixture policy. The silicon agreement column links to the measured cases and their limits.

The expandable view groups peripheral identifiers by prefix. DMA includes multiplexers, GPIO includes IO banks and SIO, timer includes PWM, and serial includes synchronous and asynchronous instances. Missing inventory entries appear as dots. A verified timer instance can still lack tests for a particular channel, mode or clock.

The GPIO/AF campaign matched 36 routes. The separate ADC campaign accounts for one additional route in the documented combined result of 37/43. Never sum the replay frames and route counts. The two I²C routes are inconclusive without external pulls. Four routes are blocked. Repeated controls and held-out seeds provide distinct evidence for existing requirements.

## Specification for the unified case catalogue

This section defines the next reporting layer. The current generator does not infer case-level calibration from inventory labels. Cortex-emu owns implementation metadata. Cortex-probe owns the catalogue, physical observations, fixtures and replay evidence.

### Common test families

| ID | Required behavior | Expand by |
| --- | --- | --- |
| SYS | Identity, revision and reset values | Part, revision, boot mode |
| CPU | Arithmetic, flags, branches, loads and stores | Encoding, boundary operands |
| EXT | DSP, FPU and vector operations | Implemented extension, rounding, saturation |
| EXC | Faults, entry, stacking and return | Exception, nesting, stack |
| MEM | SRAM, flash, aliases and protection | Region, width, alignment |
| BUS | Wait states, contention and arbitration | Clock, master, load |
| CLK | Oscillators, PLL, gating and switching | Source, divisor, transition |
| RST | Reset, watchdog and sleep | Cause, retention, wake source |
| GPIO | Input, drive, release, pulls, locking | Bonded pad, mode, direction |
| AF | Routing, remap and ownership | Signal, package pad, route |
| IRQ | EXTI, NVIC and SysTick | Source, priority, nesting |
| TIM | Count, PWM, compare, capture, encoder, break | Instance, channel, mode, rate |
| COM | UART, SPI, I²C, CAN and USB | Role, format, rate, errors |
| ANA | ADC, DAC, references and comparators | Channel, source, sampling time |
| DMA | Transfers, chaining and arbitration | Request, width, burst, priority |
| ACC | CRC and device accelerators | Instance, operation, input vector |
| DBG | SWD, JTAG, DWT and debug state | Transport, feature, clock |
| INT | Trigger chains and concurrent activity | Producer, consumer, load |
| HIL | Feedback, disturbances and recovery | Logical ports, scenario, limits |
| PERF | Latency, throughput, jitter and saturation | Clock, workload, measurement method |

### Case identity and evidence

Define a stable case such as `TIM.PWM.DUTY.001` with prerequisite capabilities, stimulus, expected observations, units, acceptance rule and expansion axes. Resolve hardware availability from the device and package specification independently of emulator support. Keep the fixture and physical probe GPIO assignment outside the case identity.

| Record | Required fields |
| --- | --- |
| Requirement | Catalogue revision, case ID, target part and package, instance, mode, channel, target route when relevant, canonical parameter tuple |
| Execution | Requirement key, run ID, device revision, DUT or probe role, board, fixture, routing and policy revisions, seed, clock tree, firmware and module hashes |
| Observation | Evidence path and hash, measured value, unit, uncertainty, timebase, missing samples, cleanup result |
| Comparison | Observation ID, emulator commit, expected and actual values, comparator version, tolerance, verdict, first divergence |
| Calibration | Model version, fitting dataset, independent validation dataset, operating envelope and worst residual |

Deduplicate by normalized requirement key. A repeat, seed or probe pin swap adds evidence to the same requirement unless it changes a declared axis. Track hardware revisions separately when behavior differs. A physical RP2350 operating as a probe cannot automatically qualify the emulated RP2350 as a target.

Example expansion for one PWM route uses four frequencies and seven duty settings, yielding 28 points when all are supported. At 0% and 100% assert a constant level over a measured interval. For intermediate duties measure complete periods and high times. Preserve target clock quantization and capture uncertainty. A run missing a required edge cannot pass a period assertion.

### Status and denominator rules

Track applicability, implementation, executable test, fixture access, silicon observation, comparison, timing fit, held-out validation and current regression separately. A device can have observations before emulator support exists.

| Display | Rule |
| --- | --- |
| N/A | Device specification excludes the feature. Exclude from the applicable denominator. |
| Unknown | Applicability unresolved. Expose a separate count and flag the inventory as incomplete. |
| Missing | Applicable with no qualifying record. Keep in denominator. |
| Blocked | Applicable but fixture, policy, equipment or adapter prevents execution. Record reason and remedy. |
| Inconclusive | Evidence incomplete, ambiguous or uncertainty overlaps the limit. |
| Mismatch | Conclusive comparison outside tolerance. Preserve the failing artifact. |
| Match | Required functional assertions agree. Timing remains independent. |
| Stale | Historical comparison lacks replay for the selected emulator revision. Preserve it in history. |

Never count a skipped test, failed setup or cleanup error as a pass. Report conflicts between repeated runs as unstable until reconciled. For an upper limit, pass if the upper measurement bound meets the limit, fail if the lower bound exceeds it, otherwise report inconclusive. Freeze tolerances and fitting data before independent validation.

### Target summary after evidence migration

| Target | Applicable | Test ready | Accessible | Observed | Matched | Mismatch | Inconclusive | Blocked | Timing fit | Held-out |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Example only | 100 | 90/100 | 85/100 | 80/100 | 70/100 | 3 | 7 | 15 | 20/40 | 12/40 |

The example has 70/73 conclusive agreement and 70/100 differential coverage. Timing uses the 40 timing-applicable requirements. A zero denominator renders as a dash. Show common baseline results separately from device-specific extensions so larger inventories remain comparable. Never average percentages across overlapping families.

Use optional cumulative badges only when prerequisites are met. L0 inventoried, L1 implemented, L2 unit tested, L3 silicon observed, L4 matched, L5 timing fitted, L6 independently validated, L7 stress qualified. Mark timing-inapplicable cases explicitly. Keep the dimensions visible even when the cumulative badge cannot advance.

### Evidence migration and acceptance

1. Import STM32C011 fixtures and STM32F103 campaign records with provenance. Preserve unmapped aggregates separately. Reconcile STM32F401 CRC observations with their primary evidence before awarding case credit.
2. Run the same applicable CPU, memory, GPIO, IRQ and timer baseline across targets. Generate gaps for missing adapters, wiring, executable tests and current replay separately.
3. Derive the target summary and a machine-readable gap list from the same normalized cases. Include the next action, blocker, required fixture and evidence link for each gap.
4. Test that a new target appears automatically, replays do not inflate coverage, changing emulator revision invalidates current comparisons, and a held-out record cannot also train its model.
5. Reject unexplained denominator shrinkage, evidence without provenance and regressions hidden by a change of fixture. Publish catalogue differences alongside each coverage change.
