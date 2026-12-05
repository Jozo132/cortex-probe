# Profile A SRAM Analysis

This note and the `host/src/sram-analysis.js` comparator are analysis-only. They do not capture from hardware, alter Cortex-emu, or supply physical observations. The physical expected series remains a read-only input; reports go to a new path and include SHA-256 digests for both inputs, their ordered observations, and the summary body.

## Existing Baseline

From the repository root, with the `probe_pinout_observer_tests` target built against the checked-out Cortex-emu pin `f7fc91cb4f0b488256982b34b24c8a6e1d3522a6`:

```sh
node host/cli/replay-characterization.js evidence/stm32f103/characterization-profile-a-20261204.json.gz build-tests/probe_pinout_observer_tests --verify-profile-a /tmp/profile-a-baseline-replay.json
```

This exact-image offline replay validates the embedded image SHA-256 before execution. The recorded Profile A run is 476 frames: 468 match, while eight VREFINT cases remain inconclusive because the model has no independent analog reference. A match means agreement for the modeled observations and recorded inputs; it is not new silicon evidence or general peripheral validation.

## New Observation Contract

Use the comparator once the SRAM agent and DMA guards, physical expected series, and corresponding model trace exist. Inputs are JSON and must use `format: "cortex-probe-ordered-observations"`, `schemaVersion: 1`, identical `scenarioId`, `profile`, `timebase`, `seedPlan`, and `provenance.targetImageSha256`. The reference has `source: "physical"`; the candidate has `source: "model"` and a 40-character `provenance.modelPin`. Each physical item carries `sequence`, `id`, `seed`, `partition`, immutable `expected`, and an inclusive `window: {start, end}`. Its model counterpart carries the same identity fields plus `actual` and integer `time` in the same declared timebase.

`seedPlan` has disjoint integer arrays `training` and `heldOut`; every observation must belong to its declared partition. The report counts both partitions separately and reports all differing fields at the earliest divergent position. It does not infer that held-out data was excluded from model tuning: that remains an experiment-design and provenance obligation. The CLI refuses to overwrite a report or input file.

```sh
node host/cli/analyze-sram-observations.js physical-sram-series.json model-sram-replay.json /tmp/sram-comparison.json
```

Exit status is zero only when all ordered values, identities, and timestamps match. The summary contains raw-file hashes supplied by the CLI and canonical hashes of each observation list; `integrity.summarySha256` hashes the complete summary with that one field omitted. A mismatch still writes the report and exits nonzero.

## Coverage And Limits

| Part or harness | Recorded domain and resolution | Route | Current limit |
| --- | --- | --- | --- |
| STM32F103 medium-density, revision `0x2003` | Existing physical SRAM fixture: 64 bytes at `0x20000100`, eight 32-bit patterns, readback equality; requested SWD half-period 2 us | Offline byte/value comparison is meaningful only for the same target image, address range, and operation order | The half-period is a requested setting, not a calibrated measurement resolution. No retention, power-cycle, temperature, or electrical claim. Target authenticity is recorded as unverified. |
| Profile A observer + pinned Cortex-emu | 476 recorded mailbox frames; deterministic values/statuses, with modeled timer timing where a recorded tolerance exists | Exact-image replay using the command above; current-model comparisons need no model change when the experiment maps to an existing supported operation | Eight VREFINT cases are inconclusive; a model match does not establish analog accuracy or external signal timing. |
| Future SRAM agent and DMA guards | Ordered samples, declared seed partitions, common timebase and per-observation windows | `analyze-sram-observations.js` compares physical expectations with a model trace and preserves the first divergence | No new SRAM-agent observations or model capability are included here. Do not treat generated/synthetic test values as silicon results. |
| Electrical, retention, or independent power-cycle behavior | No calibrated domain or resolution in the current evidence | Not comparable through this tool | Requires separate instrumentation and authorized physical captures; NRST/software reset is not a power cycle. |

The comparator does not normalize byte order, sort observations, widen windows, or average seeds. Sequence, seed partition, target image, and timing timebase must be aligned before a comparison is accepted.