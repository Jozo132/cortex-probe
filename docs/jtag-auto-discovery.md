# JTAG auto-discovery and bounded exploration

## Commands

On a new, authorized fixture with one Master owner, use an explicit probe serial (or `--port`). Without a source option, only the reset-selected data path is explored. Add `--select-jtag` for a known Arm SWJ port currently in SWD. `--candidate family.json` can be repeated to compare family descriptions; it never authorizes an instruction. For a generic target, the command releases its JTAG lease but does not assume the target supports SWD or a specific recovery procedure.

```sh
node host/cli/jtag-discover.js discover --serial "$SERIAL" --output "build/jtag-$(date +%s).json"
```

Reproduce the Profile A layout result and exact observer recovery:

```sh
node host/cli/jtag-discover.js discover --serial 06CA3118C2203560 --profile-a-recovery --layout-source host/targets/blue-pill-rp2350a.json --output "build/jtag-profile-a/layout-$(date +%s).json"
node host/cli/jtag-discover.js replay evidence/stm32f103/profile-a-jtag-runtime-20261205.json
```

Each pair uses two independently seeded shift patterns; `--bound` limits reset DR search to at most 4096 bits. The version 1 runtime JSON includes raw trials and hashes, the adapter identity, and target IDCODEs in TDO-first order. The `.captures.jsonl` journal saves each completed trial before decoding. A zero reset bit is interpreted as single-bit BYPASS only under IEEE 1149.1 reset framing. Variable prefixes, malformed IDCODE framing, or no unique delay are marked ambiguous rather than assigned to a part.

`--layout-source` is an explicit operator attestation, not a discovery hint. Supply a documented TDO-first layout with a citation in `reference`, each TAP's `idCode`, optional `idMask`, and `irBits`. The ID mask must cover the non-version bits. The sum of `irBits` is the trusted upper bound used to flush the IR chain to all-ones BYPASS before Update-IR. The tool measures aggregate IR, looks for Capture-IR `01` signatures in both trials, and measures the all-BYPASS data path. Multiple legal splits remain candidates; the documented split is separate.

`--sample-source` uses a standalone JSON object with the same layout fields and `sampleTap` (zero-based TDO-first index), `sampleOpcode` (integer), `behavior: "sample-preload-no-pad-drive"`, and optional `maxDataBits`. Use it only with a trusted device-specific reference establishing the opcode and its behavior for that silicon; an ID match alone does not establish an opcode. SAMPLE may update preload latches, but must not drive pads. The tool verifies IR and BYPASS delays before selecting SAMPLE for the named TAP and BYPASS for all others. It measures the full data-path delay twice, then subtracts the other TAPs' BYPASS bits. No EXTEST or unknown-opcode search is provided.

## Fixture evidence and scoring

`jtag-map.js plan` emits per-channel patterns for a caller-controlled fixture. Run it with different seeds for training and held-out validation and use different line orders. The command does not drive hardware. Feed `infer` a version 1 capture JSON with `channels`, `scanBits`, `chainStatus`, `leadingBypassBits`, `trailingBypassBits`, `levelSource`, and `runtimeProfileSha256`. `training` and `validation` each contain `seed`, `order`, and `frames`; `transitions` maps each channel to its low/high/low frames. Each frame has independently observed `levels` (`0`, `1`, or `null`), `captureHex`, and `sha256` of the captured bytes. Commanded levels alone are not observations. Inference excludes BYPASS bits and retains repeated correlation candidates without guessing package pins.

```sh
node host/cli/jtag-map.js infer fixture-captures.json --output frozen-map.json
node host/cli/jtag-map.js score frozen-map.json --map-sha256 "$MAP_SHA256" --reference reference.json --output score.json
node host/cli/jtag-map.js attach frozen-map.json --map-sha256 "$MAP_SHA256" --runtime runtime.json --output mapped-runtime.json
```

Retain the hash printed by `infer` before loading the comparison reference. The reference schema is version 1 with `source` and a `channels` object keyed by fixture channel with `scanBit` and optional `packagePin`. Scoring separates correct, incorrect, ambiguous and unobserved, and does not change the frozen map. `attach` checks the original runtime hash and SAMPLE/BYPASS geometry. Neither offline command needs a WASM rebuild.

## Profile A results, 2026-12-05

One owner used serial `06CA3118C2203560`, installed build `d8ddef73b9155bd2df1384cf`, and a configured 10 us half-period (50 kHz nominal ceiling). The first run supplied no family, layout, or SAMPLE data. It measured a 64-bit reset DR delay and decoded `0x3BA00477` then `0x16410041`. The subsequent RM0008 Rev 21 layout-only run independently confirmed 64 DR bits, 9 aggregate IR bits, a unique Capture-IR split of 4 then 5, and a 2-bit all-BYPASS path. No SAMPLE instruction was selected. Each run restored ordinary SWD, verified the exact observer and flash lock `0x80`, matched Master INFO, and confirmed passive GPIO. Fresh postflight request/ack pairs: `9/9` and `11/11`. No HIL lines were driven.

The [replayable runtime profile](../evidence/stm32f103/profile-a-jtag-runtime-20261205.json) has SHA-256 `22be82d6d4155d2ccf61fd9ecd1d5b06c82046b640f9287f1c3294a92df1f5d4`. The raw blind run and both journals remain in ignored build storage. The focused JTAG suites passed 20 tests. Existing BSDL and fixed Profile A commands are unchanged for callers.

**Still open:** RM0008 documents the chain, but does not establish the ST boundary TAP's SAMPLE opcode. The original LQFP48 BSDL has not been obtained; no SAMPLE length, physical correlation, frozen physical map, or vendor comparison exists. The resident observer's timed `DRIVE`/`PATTERNS` path arms the independent watchdog and restores input mode on completion or cancellation, but rejects locked pins and is capped at 20 ms total. On this locked bench, a bounded SRAM job cannot override the GPIO lock either; unlocking requires a target reset. Neither a reset/unlock transition fixture nor a synchronous host-to-target capture within that drive window was qualified. A probe-driven fallback still needs a firmware-owned, expiring SAMPLE-only handoff bound to the receiver check and D0 mask; the current live SWD guard rejects JTAG. No drive authorization was weakened and no firmware was redeployed.