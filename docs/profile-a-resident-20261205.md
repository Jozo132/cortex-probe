# Profile A resident qualification, 2026-12-05

Starting merge: `8563d7b8877d406755d4a766fd2ced9f61f0baaf`, containing resident `1ded2b5033f0dade33e0ff848e1b43fec19a3fae`, flash `71ee5f3f433b9bdad8934de6251586890ffab1b5`, and chain `30909915c4fed954fa43f26465cf92598c1505c7`. Verified implementation: `b10a3a1`. The Cortex-emu gitlink and checkout both remained `f7fc91cb4f0b488256982b34b24c8a6e1d3522a6`; WASM SHA-256 `863ec19475af0a5cb85f6ad5a84bbe713c832c0c4a4e23ce0eb79279b5e60e00`. No model correction was applied.

One operator owned Profile A Master (`06CA3118C2203560`, build `27daef79898597979a16d3a5`) throughout. The target reported DBGMCU ID `0x20036410` and raw UID `1f0037000831343039303142`; silicon authenticity was not independently established. The pinned 6,956-byte observer SHA-256 is `9f6693551c9402a870e25bb608e7eb7c26ee9b3343057d23c924d1ed8dd75375`.

## SWD ownership and flash

Firmware status `4` is `STATUS_DENIED`: SWD authorization requires non-stopped Replay mode; a conflict acquiring the physical lease after authorization instead returns `5`. The original CLI tried to acquire twice using the same buffered object. The first attempted fix closed that object at preflight, but reused it for execution: its subsequent close was a no-op, leaving postflight to acquire again without a release. The prior failures only logged the rejected command/status, not their phase. The corrected physical no-write trace (`06CA3118C2203560:246962`) shows CLI preflight, `runSramAgent` execution, and CLI postflight independently entering from Replay (`mode=0`, `stopped=false`), proving Master ownership with SWD selection and transfers, and releasing to Replay each time. The host trace ID identifies the serial connection/process; firmware does not expose a wire session ID. The focused regression models exclusive acquisition and refuses reopening a closed buffered object.

Before granting write permission, the no-write run measured an 8,556-byte upload: 640.562 ms block write, 641.190 ms independent readback (13.04 and 13.03 KiB/s). Its execution phase recorded 2,316 SWD transfer/batch requests, 202,095 request-payload bytes and 28,586 successful SWD transactions. Across execution, including restore, the block writer used six blocks, 570 write batches, and 30,580 bytes, with no fallback words. No WAIT, fault or parity failures occurred. Payload figures count SWD transfer/batch command payloads, not protocol headers, setup, locks, or replies.

| Workload | End to end (s) | Preflight / execution / postflight read (s) | Upload write / verify (s) | Before-resume verify (s, part of execution) | Erases / halfwords | SWD round trips / payload bytes | SWD transactions / image KiB |
| --- | ---: | --- | --- | ---: | --- | --- | ---: |
| Identical, zero writes | 9.562 | 0.540 / 8.261 / 0.539 | 0.641 / 0.639 | 0.539 | 0 / 0 | 2,743 / 245,872 | 5,120.29 |
| One changed page, then restore | 9.676 | 0.543 / 8.372 / 0.537 | 0.638 / 0.642 | 0.536 | 2 / 812 | 2,801 / 247,148 | 5,145.91 |
| Forced seven-page rewrite | 10.006 | 0.541 / 8.700 / 0.542 | 0.637 / 0.634 | 0.540 | 7 / 3,478 | 2,957 / 250,580 | 5,214.80 |

The one-page trial changed `.ARM.exidx` metadata at offset 6952 (`0x08001b28`) from `0x0001` to `0xa55a`, then restored it. The SRAM agent independently compares each byte of the changed page to its buffered variant; external SWD verifies the restored seven-page span, not the intermediate variant. All three jobs independently checked all seven pages against the preflight snapshot while halted, checked the controller lock, resumed the approved observer, then reacquired SWD and independently verified bytes and lock again. The older host polling fallback was not modified. The equivalent forced rewrite improved from 19.884662 s to 10.005565 s (1.987x, 0.679 verified KiB/s), including the explicit pre-resume gate. Do not compare skip or one-page timing with the seven-page baseline. See the [flash-agent commands](../targets/stm32f103c8/flash-agent/README.md).

## Resident DMA and TIM2

One 2,792-byte upload (SHA-256 `24ffc5686d39341eb04298bb9847af30b082565428907334c22e5d4c88783502`), one verified SRAM/core restoration, no reset or re-upload between seven batches. Peripheral state is restored between cases by the agent. Sequences 1 and 3 matched on all eight functional fields, excluding timestamps and cycle counts. The observer acknowledged a fresh request following cleanup.

| Batch ID | Case set | Seed | Cases | Deadline (ms) | Result checksum |
| ---: | --- | ---: | ---: | ---: | ---: |
| 1 | Original fixed DMA | 1831565813 | 8 | 5000 | 2884323311 |
| 2 | Original TIM2 | 0 | 8 | 5000 | 379252361 |
| 3 | Fixed A-B-A repeat | 1831565813 | 8 | 5000 | 345759758 |
| 4 | Original held-out DMA | 1584341630 | 8 | 5000 | 2453812331 |
| 5 | Expanded fixed DMA | 305419896 | 8 | 5000 | 4225575066 |
| 6 | Expanded held-out DMA | 3381557843 | 8 | 5000 | 2262450334 |
| 7 | Expanded replay, 256 words, two repetitions | 3381557843 | 1 | 5000 | 1321752822 |

Verified upload: 1047.777 ms write plus 206.666 ms readback. The 41 cases after first job ran at 23.449 verified cases/s, including host staging, polling, and 226.427 ms of result drain. This is host-observed throughput, not target instruction throughput. Expanded replay completed with zero functional differences; first timing difference was forward DMA, 3260 silicon cycles vs 944 model cycles.

## Chain, timing and reset boundaries

The integrated image (`6eb4528b4454f8d9978ea614b374189c634dd1c736c67ff88e558c75f7fbb3a6`) had Thumb handler `0x20001181` in vector slot 27. Four consecutive resident batches (six fixed, six held-out, repeat each) passed in one upload. Cases covered TIM3 divisors 1/2/4/8, sample-time codes 5/6/7, DMA lengths 1/2/3/4/6/8 and DWT off/on. All 24 completed with one IRQ, the expected DMA count, intact guards, and raw channel flags `0x7` (GIF/TCIF/HTIF, not TEIF). The two original batches replayed with zero digital-structure differences. Raw ADC codes differed in 26 fixed and 24 held-out samples; the first difference in each was 1502 on silicon vs 512 in the model. There is no independent analog VREFINT match claim.

| Timed case | TIM3 divisor x period x samples | Sample code | Timer start to IRQ read (cycles) | Timer start to completion read (cycles) |
| --- | --- | ---: | ---: | ---: |
| Fixed 0 | 1 x 2048 x 1 | 5 | 2549-2550 | 2653-2654 |
| Fixed 1 | 2 x 1280 x 4 | 6 | 10835 | 10939 |
| Fixed 2 | 4 x 768 x 8 | 7 | 26184 | 26288 |
| Held-out 0 | 1 x 2816 x 8 | 6 | 23123 | 23233 |
| Held-out 3 | 8 x 384 x 2 | 7 | 7751 | 7855 |
| Held-out 4 | 8 x 320 x 6 | 6 | 15959 | 16063 |

DWT timestamps are raw HCLK cycles (nominal 8 MHz HSI, 125 ns nominal counter step, six-cycle measured read overhead in this image). The first timestamp precedes the timer enable write and the IRQ endpoint is a read inside the handler, not the IRQ assertion or exception entry. The trace cannot separately identify TRGO propagation, ADC aperture/end of conversion, individual DMA transfers, or interrupt latency. No RP2350 edge observations were made for this internal-only chain. Repeat spread was 0-1 cycles over two repetitions per case; this is not a calibrated tolerance.

The matched 0/8/16/32 instruction probes repeated identically. Silicon NOP spans were 21/29/37/53 and ALU spans 23/31/39/55; model spans were 16/24/32/48 for both. The slope was one cycle per instruction in each sequence; the observed fixed block differences were five and seven cycles. The direct read-overhead difference was six versus three on the integrated image, including the chain, but the DMA/TIM2-only qualification image measured three on silicon. These observations do not identify the microarchitectural cause and do not justify a model correction.

An explicit `AIRCR.SYSRESETREQ` halted at observer PC `0x08001ac0`, with `DFSR.VCATCH` set and `RCC_CSR.SFTRSTF` present. The earliest read in that setup was `RCC_CR=0x3683`, about 3.228 ms after requesting reset, while still at the pinned reset vector and before running the observer. `RCC_CSR=0x1c000000` before and after contains accumulated sticky flags, which were not cleared. This was not a POR/BOR or pin-reset experiment.

## Reproduce and close

Run the host commands from the repository root. Start a new output directory for each capture. All hardware commands require exclusive ownership of the specified fixture.

```sh
root=$PWD/build/bench-resident
serial=06CA3118C2203560
uid=1f0037000831343039303142
fixtures=evidence/stm32f103
mkdir -p "$root"
arm-none-eabi-gcc -std=c11 -mcpu=cortex-m3 -mthumb -Os -ffreestanding -fno-builtin \
  -fno-unwind-tables -fno-asynchronous-unwind-tables -Wall -Wextra -Werror -pedantic \
  -c targets/stm32f103c8/sram-agent/main.c -o "$root/agent.o"
make -C targets/stm32f103c8/sram-agent AGENT_OBJECTS="$root/agent.o" OUT_DIR="$root/initial"
make -C targets/stm32f103c8/sram-agent OUT_DIR="$root/chain"
node host/cli/run-f103-sram-agent-resident.js "$serial" "$uid" "$root/initial" \
  "$(sha256sum "$root/initial/agent.bin" | cut -d' ' -f1)" 1831565813 "$root/resident-qualified.json" --qualify
node host/cli/replay-f103-sram-agent.js "$fixtures/profile-a-expanded-dma-20261205.json" "$root/initial/agent.bin"
for campaign in chain timing; do
  node host/cli/run-f103-sram-agent-resident.js "$serial" "$uid" "$root/chain" \
    "$(sha256sum "$root/chain/agent.bin" | cut -d' ' -f1)" 1831565813 "$root/$campaign-physical.json" "--$campaign"
done
for fixture in profile-a-chain-fixed-20261205 profile-a-chain-held-out-20261205 profile-a-dwt-lengths-20261205; do
  node host/cli/replay-f103-sram-agent.js "$fixtures/$fixture.json" "$root/chain/agent.bin"
done
node host/cli/capture-registers.js --serial "$serial" --software-reset-catch --output "$root/software-reset-catch.json"
node host/cli/cortex-probe.js characterize --serial "$serial" --suite all --evidence "$root/profile-a-final.json"
node host/cli/capture-registers.js --serial "$serial" --verify-liveness --output "$root/final-liveness.json"
node host/cli/replay-characterization.js "$root/profile-a-final.json" \
  build-tests/probe_pinout_observer_tests --differential "$root/profile-a-final-replay.json"
```

Final Master INFO succeeded. Exact observer bytes, fresh mailbox `1 -> 1`, controller `FLASH_CR=0x80`, and zero RP2350 GPIO output enables or drive owners were independently observed after characterization. Fresh differential: 566 frames, 558 matches, 0 mismatches, 0 unsupported, 8 inconclusive. First nonmatch: frame index 558, sequence 567, ADC channel 17, no independent virtual VREFINT reference. This matches the prior baseline. Native replay executable SHA-256 `5323560e83324c343b129df0dc4cab52b42110ae28eb37a86d5efc0189d62b6d`. Offline: 86 host tests, 15 CTests, and native agent tests passed.

### Evidence digests

Raw captures and traces remain under ignored `build/bench-resident/`. The retained replay inputs are unmodified copies (their byte digests match the original captures).

| Artifact | SHA-256 |
| --- | --- |
| `resident-qualified.json` | `4f61533bec3a3bbeb992d72e7c99a06480e9ffad7d2756137dbc1fe5d303cd55` |
| [expanded DMA fixture](../evidence/stm32f103/profile-a-expanded-dma-20261205.json) | `986f5ca1d4887dad15f9c9373fced7469912703cf1a62ebe5a43e6b4da8666b1` |
| `resident-expanded-replay.json` | `b91274c4e6217993fa8c244405a083a55793de9cbe84325d931d16e7aa5ed4c3` |
| `flash-skip-measured.json` | `532ec5a9dfd60396a5ecc419a153e4da8d6da3845b07577463ed728eb27df8d5` |
| `flash-final-skip.json` | `028e8868ed662450ccfce6b2b1b62e33e212126d036fc2ed02b410f00a32851e` |
| `flash-final-padding-cycle.json` | `c9f3ad2486bfde5219ae6a944cec2a61a30dd6abd2c1abcfae4dd4b644552731` |
| `flash-final-rewrite.json` | `a605f7872e22f403128a110e73853142a2e54f4945591ab174ea34d5a2081e6e` |
| `chain-physical.json` | `d45b9d7f2420d074a70977b8f9910f4adfeb20ef033520291f3acc37696e56a4` |
| [fixed chain fixture](../evidence/stm32f103/profile-a-chain-fixed-20261205.json) | `89a86c8850fdbf677b31d9663ca17898171f06a2bf55c681d1428098309e0d4e` |
| [held-out chain fixture](../evidence/stm32f103/profile-a-chain-held-out-20261205.json) | `4cf4c4377e9d27dc339062fbeecdbc85764e005656c9d1fce7882def7a1efe17` |
| [DWT lengths fixture](../evidence/stm32f103/profile-a-dwt-lengths-20261205.json) | `d3b29dec950d47d9ac01500c0b6f97baab90e905b48b98c4b3d70fe7f2237a2d` |
| `software-reset-catch.json` | `e312b2f12a9ab9fec1e0ac1d9a50857b9604b62209b94ff06da7a45834db6059` |
| `profile-a-final.json` | `74d8e1753819de3aa0a1ae6582d0e774f82a56e659fd17224bba2d586a783824` |
| `profile-a-final-replay.json` | `ea1cceedde341b882210cc11d173adb4b7a2081fe28be804699b067a04c22d6e` |
| `final-liveness.json` | `92b10aaeddabcff762ee92ade94ec793b33d87c7b6383f341da3b6fb68472efa` |