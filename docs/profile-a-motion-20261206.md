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

## Physical verdict

The single campaign completed 48 trials with seeds `42` and `2917185653`.
The highest all-pass tested rate was **10.417 ksteps/s** (96 us period, 10/10);
the lowest rate with an observed failure was **15.625 ksteps/s** (64 us,
4/10 passed). The next point, 20.833 ksteps/s (48 us), passed 0/8. Each slower
tested point passed both seeds. These are burst rates for the fixture's
three segments with settling pauses, using 32 us probe sample ticks and
two-tick A/B spacing. They are not a continuous throughput claim or a
guarantee at untested rates.

| STEP period | Trial passes | Accepted latency samples | Min / p50 / p95 / max (us) | Peak-to-peak (us) |
| --- | ---: | ---: | --- | ---: |
| 96 us | 10/10 | 225 | 137.125 / 643.250 / 1440.000 / 1755.750 | 1618.625 |
| 64 us | 4/10 | 84 | 146.875 / 731.000 / 1681.375 / 1699.375 | 1552.500 |
| 48 us | 0/8 | 0 | Not reported | Not reported |

Across all passing trials, 759 latency samples were accepted. The nominal
STM32 timestamp increment was 0.125 us; the maximum observed GPIO poll
interval was 18.125 us and GPIO access delay was not calibrated. The
peak-to-peak values include output queueing within bursts and polling
uncertainty, not just timer or interrupt jitter. No STM32 hardware capture
overrun counter was available. Failed trials were excluded from latency
statistics because ordinal STEP/A/B matching may no longer be valid.

Signed A/B position error at each reversal and completion was zero for every
passing trial. At 64 us, three failures reported one output queue overrun
each (position errors `[-38, -22, -58]` transitions in each); three other
failures stayed running and counted 1, 2, or 4 fewer STEP edges than were
emitted. At 48 us, trials stayed running but counted 9 to 13 fewer STEP edges;
final position errors were -36 to -24 transitions. No sampler backlog was
reported in any trial. STEP-count deficits on running routes are distinct
from uncertainty in the STM32's polling of the returned A/B signals; a
deficit on a stopped route also includes edges after the fault.

## Release and recovery

Master stop, unlink, and rebind checks completed; conflicts and stale
handles were rejected. Independently, the STM32 reported no intermediate
A/B codes during the replacement-arm observation window and read all four
receiver inputs high under their pull-ups after the routes were released in
all 48 trials. That is a sampled level check, not proof of no short glitches,
output impedance, or a timed observation of pin release at the unlink reply.
Queued-edge unlink ordering remains covered by the offline Master test.

All 48 trials restored and read back the full SRAM snapshot before reset,
then verified the exact pinned flash observer bytes, a fresh mailbox
acknowledgement, and flash lock. Final Master INFO matched the installed
build; all 16 HIL pins were passive SIO inputs, with no pulls, driver claims,
or observer claims. The ignored report is
`build/motion-qualification-20261206.json`, SHA-256
`ddf4600ffdd6257c7e26d8a0474d461d8d21595bce8bf6f40f1170cd42b5c4a9`.

Profile A drive remains experimental. This image does not enable the
experimental system progress watchdog. During
earlier timed-drive qualification, three no-grant watchdog resets reproduced
PA10 low, while matched no-reset controls did not. Reset and output-enable
revocation were not independently timestamped. Normal unlink and post-release
readback in this campaign do not resolve that reset limitation.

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