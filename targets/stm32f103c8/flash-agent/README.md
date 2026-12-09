# STM32F103 SRAM Flash Agent

This separate Cortex-M3 image runs from SRAM through the existing `runSramAgent` one-shot lifecycle. It is authorized only for the documented Profile A target UID `1f0037000831343039303142`, the observer image SHA-256 `9f6693551c9402a870e25bb608e7eb7c26ee9b3343057d23c924d1ed8dd75375`, and the exact image span `0x08000000 + 6956` bytes. The local agent checks the UID and device ID again, checks a CRC of its embedded payload, limits itself to seven 1 KiB pages, preserves bytes beyond the image in each erased page, verifies target readback, and locks the controller on exit. It contains no mass-erase or option-byte operation.

## Offline Build And Tests

Prerequisites: `arm-none-eabi-gcc`, `arm-none-eabi-objcopy`, `arm-none-eabi-nm`, a host C compiler, and Node.js 20 or later. No network access or hardware is needed for these checks.

```sh
make -C targets/stm32f103c8/flash-agent OUT_DIR=/tmp/cortex-probe-stm32-flash-agent
make -C targets/stm32f103c8/flash-agent test OUT_DIR=/tmp/cortex-probe-stm32-flash-agent
node --test host/tests/f103-flash-agent.test.js host/tests/swd-write32-block.test.js
```

The operator must separately provide the exact offline-built observer binary at `targets/stm32f103c8/pinout-observer/.wicro/build/firmware.bin`. The CLI checks its fixed SHA-256 before opening the probe.

## Physical Jobs

These commands are not part of offline validation. Run them only on the identified Profile A fixture with exclusive probe ownership, stable target power, an idle observer, ready 8 MHz HSI, a locked controller, the exact authorized UID/image installed, and erased `0xff` padding through the end of page seven. Do not start a job after observer drive commands; first ensure its GPIOs are passive. A power loss or debugger/transport failure during erase/program can leave the observer incomplete; SRAM execution cannot make flash updates atomic.

From the repository root, build the local agent and set the explicit fixture values:

```sh
agent=/tmp/cortex-probe-stm32-flash-agent
image=targets/stm32f103c8/pinout-observer/.wicro/build/firmware.bin
serial=06CA3118C2203560
uid=1f0037000831343039303142
image_sha=9f6693551c9402a870e25bb608e7eb7c26ee9b3343057d23c924d1ed8dd75375
agent_template_sha=$(sha256sum "$agent/agent.bin" | cut -d' ' -f1)
```

Each command requires the exact span explicitly. `skip` verifies identity and performs zero flash erase/program operations. `padding-cycle` changes the `.ARM.exidx` metadata halfword at image offset 6952 (`0x08001b28`) from `0x0001` to `0xa55a`. The SRAM agent verifies the complete changed page and rewrites that same page with its original contents before the host resumes the observer. `rewrite` forces all seven occupied pages to be erased and the 6,956-byte image rewritten. Both mutating jobs require `--confirm-write`.

```sh
node host/cli/run-f103-flash-agent.js --serial "$serial" --expected-uid "$uid" --image "$image" \
  --expected-image-sha256 "$image_sha" --agent-dir "$agent" \
  --expected-agent-template-sha256 "$agent_template_sha" --span-start 0x08000000 \
  --span-length 6956 --mode skip --output /tmp/f103-flash-skip.json
node host/cli/run-f103-flash-agent.js --serial "$serial" --expected-uid "$uid" --image "$image" \
  --expected-image-sha256 "$image_sha" --agent-dir "$agent" \
  --expected-agent-template-sha256 "$agent_template_sha" --span-start 0x08000000 \
  --span-length 6956 --mode padding-cycle --confirm-write --output /tmp/f103-flash-padding.json
node host/cli/run-f103-flash-agent.js --serial "$serial" --expected-uid "$uid" --image "$image" \
  --expected-image-sha256 "$image_sha" --agent-dir "$agent" \
  --expected-agent-template-sha256 "$agent_template_sha" --span-start 0x08000000 \
  --span-length 6956 --mode rewrite --confirm-write --output /tmp/f103-flash-rewrite.json
```

Every job preflights the full seven-page snapshot and erased padding. The host independently verifies all seven pages and the lock before resuming the observer, then reacquires SWD for a postflight readback. Reports include phase times, SWD requests and transactions, flash operation counts, readback digests, and cleanup outcome.

For the runtime-connected A2 fixture, select `--probe-profile blackpill-connected`. The optional `--half-period-us 1` setting has been tested on the identified probe and target; the default remains 2 us for other setups. `--discard-sram-on-reset` explicitly discards target SRAM and core state, then resets the target instead of snapshotting and restoring them. It is suitable only when losing the running application's state is acceptable. The exact flash image, page tail and controller lock are still independently checked before reset and again after reconnect; a failed pre-reset check prevents reset. Neither flag changes flash authorization, the allowed image, or the required `--confirm-write` for mutation.

With the variables above, the verified fast rewrite is:

```sh
node host/cli/run-f103-flash-agent.js --serial "$serial" --probe-profile blackpill-connected \
  --expected-uid "$uid" --image "$image" --expected-image-sha256 "$image_sha" --agent-dir "$agent" \
  --expected-agent-template-sha256 "$agent_template_sha" --span-start 0x08000000 --span-length 6956 \
  --mode rewrite --confirm-write --half-period-us 1 --discard-sram-on-reset --output /tmp/f103-fast-rewrite.json
```

## Connected A2 Timing

On 2026-12-09, the same identified target and 6,956-byte observer were rewritten over seven pages with full readback, once per setting. Probe `06CA3118C2203560` ran `abi3-connected-20261209`. Times include preflight, agent upload and verification, execution, pre-reset verification, observer liveness and postflight verification.

| SWD half-period | Target state | End-to-end | Verified throughput | SWD transactions |
| --- | --- | ---: | ---: | ---: |
| 2 us | Preserve SRAM and core | 9.93 s | 0.684 KiB/s | 35,436 |
| 1 us | Preserve SRAM and core | 6.11 s | 1.112 KiB/s | 35,616 |
| 1 us | Discard SRAM and reset | 3.34 s | 2.034 KiB/s | 17,443 |

Each rewrite erased seven pages and programmed 3,478 halfwords; all full-page checks matched, the flash controller was locked, the observer acknowledged, and no SWD WAIT, fault, parity, bad-ACK or I/O errors were recorded. These single-run results are for this pinned observer and fixture, not a general-purpose flashing throughput claim.