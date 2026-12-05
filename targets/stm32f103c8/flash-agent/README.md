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

Each command requires the exact span explicitly. `skip` verifies identity and performs zero flash erase/program operations (the controller is still checked and left locked). `padding-cycle` temporarily changes halfword `0xa55a` at offset 6960 (`0x08001b30`) and restores it with a page-preserving rewrite. `rewrite` forces all seven occupied pages to be erased and the 6,956-byte image rewritten. Both mutating jobs require `--confirm-write`.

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

Every job preflights the full seven-page snapshot and erased padding, then requires agent readback, one-shot SRAM/core restoration, a second full-page SWD readback equal to the preflight snapshot, and a locked controller. Reports include upload batch counts, flash polls, page erases, programmed halfwords, readback digests, and cleanup outcome. This source/build has only offline unit-test coverage; no physical job or performance claim has been made.