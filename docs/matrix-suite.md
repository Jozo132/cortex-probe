# Seeded passive module matrix

The host matrix suite plans repeatable cases from an explicit fixture, selected pins, module bindings, parameter domains, and capture limits. It executes separately linked ABI 3 modules through the existing probe API. It does not build or flash probe firmware. Modules are trusted native code with firmware privileges, not sandboxed programs; use only reviewed passive modules.

Start with `host/targets/matrix-a2-example.json`. Its package path and module interface are illustrative: supply a real compatible MAC3 package and its actual endpoint and parameter names. The example observes PB1 on D11; it does not configure TIM3 or ADC1, generate an encoder signal, or qualify those peripherals.

```sh
node host/tools/matrix-suite.mjs plan host/targets/matrix-a2-example.json
node host/tools/matrix-suite.mjs run host/targets/matrix-a2-example.json --serial PROBE_SERIAL
```

Package paths in `modules` are relative to the configuration file. The run command prints JSON and exits with status 2 when cases fail, are blocked, are unsupported, or are inconclusive. An observation without checks is `observed`, not a passed qualification. Planning is offline. Execution requires an already configured matching runtime pinout, an empty macro slot, and firmware supporting ABI 3 and the module service. No pinout or saved module is changed. The suite takes an Observe lease, unloads its module, and releases the lease when finished. Do not share the probe with another controller during a run.

Every bound pin must be declared with its probe channel and target package pin. `selectedPins` chooses which features are exercised; other bound pins may serve as passive reference inputs. `observe` pins are measurement-only, `reserved` pins are never admitted, and `reconfigure` grants permission for future target adapters. `changesPins` declares target pins a feature would reconfigure; these cases are currently blocked even for permitted pins because no target configuration adapter is implemented. Timed-output modules and active stimulus are not supported. The manifest is verified before loading, but admission cannot sandbox a malicious module.

Parameters and capture `hz`/`samples` can be integers (capture only), `{ "values": [1, 2] }`, or `{ "min": 1, "max": 9, "step": 2 }`. The first two iterations use each domain's minimum and maximum; later values use the configured nonzero uint32 seed. Case generation is repeatable for the same configuration, including feature and parameter ordering. All declared parameter and capture bounds must fit the module, not only the values sampled in one run.

Checks name module result fields. `{ "equals": 4 }` checks an exact integer. `{ "min": 10, "max": 20, "uncertainty": 2 }` checks a measured value against limits using the supplied absolute uncertainty in the same units; an interval crossing either limit is inconclusive. Set uncertainty to `null` when it is unknown. The caller is responsible for a valid measurement and uncertainty budget: configured numbers alone are not calibration evidence. The report records nominal sampled resolution with unknown measured uncertainty, or the edge service's reported resolution and uncertainty. Overflow, timeout, failure, and incomplete captures are inconclusive, and status is retained.

Per-feature timing uses the host monotonic clock and includes keepalive, load, start, wait, results, total case time, and poll counts. Loading is attributed to the first case after a module switch; lease acquisition, package validation, connection, and cleanup are outside case totals. These numbers characterize host workflow overhead, not signal timing or physical accuracy. Sampled captures poll first immediately, then wait one quarter of their nominal capture duration, rounded up to 1-5 ms. Edge capture retains a 5 ms interval because its duration depends on the input. Polling does not shorten a capture or omit cases, and terminal status and result checks are unchanged.

## Stress measurements

On 2026-12-09, probe `06CA3118C2203560` running `abi3-connected-20261209` observed D11/PB1 and D10/PA10 using the separately linked transition-counter module. The baseline and optimized runs each used seed 42, 150 cases per feature, and weights 1, 3, and 7. Means and 95th percentiles are host case times in milliseconds; the first case includes module load.

| Samples at nominal rate | Baseline mean / p95 | Optimized mean / p95 |
| --- | ---: | ---: |
| 64 at 1 MHz | 7.29 / 7.76 | 3.24 / 3.78 |
| 128 at 100 kHz | 7.44 / 7.67 | 4.81 / 5.04 |
| 2048 at 100 kHz | 34.11 / 34.69 | 34.12 / 34.77 |

A held-out run with seed `2917185653` completed 600 cases, including 150 additional cases with rates 10 kHz and 1 MHz, samples 1, 64, and 4096, and weights from 1 through 1000. All cases completed and returned counts within their weighted bounds. These were passive observations without an independently generated or measured reference waveform; they are not physical accuracy or timing calibration. Both observed pins were low at postflight, the outputs remained disabled, and the module slot was empty. Emulator tests separately exercise nonzero results and repeated polling.