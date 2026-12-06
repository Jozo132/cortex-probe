# Profile A motion qualification, 2026-12-06

Probe serial `06CA3118C2203560`, STM32 UID `1f0037000831343039303142`.
The read-only Master check found build `aea81a9b7aec1f5202c8e14a`, without
the STEP/DIR preset. The one authorized installation selected Profile A
build `27daef79898597979a16d3a5`, UF2 SHA-256
`20bf21848c20f0a5c3943558d7310da1394107b4463e1c01c0f928df7cef9e7c`.
The installer verified a full 4 MiB backup, SHA-256
`de98e0f99c7b4b9c99a8bb269893cd733e224c182f4aac71cc64bd22502b8566`,
programmed flash readback, passive startup, Master INFO, both CDC interfaces,
and DAP identification. The ignored local installer report and backup are
under `build/validation/61cebc512d2c2d1af2d097d4/`.

Physical results are pending. Profile A drive remains experimental. This
image does not enable the experimental system progress watchdog. During
earlier timed-drive qualification, three no-grant watchdog resets reproduced
PA10 low, while matched no-reset controls did not. Reset and output-enable
revocation were not independently timestamped. A normal unlink pass would
not resolve that reset limitation.

## Reproduction

These commands refer to the measured artifact and require a fresh bench
authorization before any physical rerun or firmware installation.

```sh
node --test host/tests/stm32-sram-runner.test.js host/tests/motion-preset-report.test.js
make -f targets/stm32f103c8/sram-agent/Makefile OUT_DIR=build/motion-fixture motion
node host/tools/motion-preset-example.mjs --authorized-bench \
  06CA3118C2203560 1f0037000831343039303142 build/motion-fixture/motion \
  da1b4e26673e56ff7975f8c999e3b8b02a5dd488ac8c8e322f4d6fc521041d92 \
  targets/stm32f103c8/pinout-observer/.wicro/build/firmware.bin \
  9f6693551c9402a870e25bb608e7eb7c26ee9b3343057d23c924d1ed8dd75375 \
  build/motion-qualification-20261206.json
```