# Native Macro Programs (ABI 1)

Build a trusted C module separately from the RP2350 probe firmware, upload it over Master, and explicitly start it. The ABI 1 execution slot is volatile and has one passive digital endpoint, with no output service or hardware event-to-output path. The optional flash store does not change the SRAM workflow. Cortex-emu and WASM are not involved on the physical probe.

On `blackpill-connected`, passive starts require an endpoint in the current runtime pin map. Timed Macro starts are denied on that profile pending output-release qualification. The runtime-routed timed backend selects the routed receiver verifier, but that does not authorize or qualify timed drive. See the [runtime audit and ABI 3 design](macro-runtime-abi3.md).

## Build and run

Install a probe firmware build that supports the macro commands once, using the normal [bench installation process](roadmap.md). Subsequent revisions use SRAM only. Run these commands at the repository root with Node.js, the installed host dependencies, and the Arm GNU toolchain. Set `SERIAL` to the Master probe's serial.

```sh
export SERIAL=06CA3118C2203560
base=$(node --input-type=module <<'JS'
import { CortexProbe } from './host/src/index.js';
const probe = await CortexProbe.connect({serial: process.env.SERIAL});
try {
  await probe.safety.observe();
  console.log('0x' + (await probe.macros.inspect()).loadAddress.toString(16));
} finally { await probe.close(); }
JS
)

mkdir -p build/macro-example
for revision in 1 2; do
  arm-none-eabi-gcc -x c - -o "build/macro-example/counter-$revision.elf" \
    -Ifirmware -DCOST="$revision" -Os -mcpu=cortex-m33 -mthumb -mfloat-abi=soft \
    -ffreestanding -ffunction-sections -fdata-sections -nostdlib \
    -Wl,-T,firmware/macro/module.ld,--defsym,MACRO_BASE="$base" <<'C'
#include "macro/module.h"
uint32_t macro_main(macro_context *context, const macro_event *event) {
    if (event->kind == MACRO_SAMPLE) {
        if (event->sample_index && context->state[0] != event->value) context->result += COST;
        context->state[0] = event->value;
    }
    return MACRO_CONTINUE;
}
C
  node host/tools/pack-macro.mjs "build/macro-example/counter-$revision.elf" \
    "build/macro-example/counter-$revision.bin" "$base" edge-counter "$revision" input 4096
done
```

Use a known, stable, 3.3 V-compatible waveform from the fixture, not another probe driver on the observed line. For this example, use the target-side `D0` route in the Profile A fixture descriptor with a known 100 Hz toggling square wave and verify its rate independently. No fixture configuration writes are made by this example. A 4096-sample window at a requested 10 kHz spans roughly 0.41 s; its asynchronous endpoints can shift the observed count by an edge, and shorter pulses can be missed. Revision 2 weights each detected transition by two.

```sh
node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout } from 'node:timers/promises';
import { CortexProbe, ProbeError } from './host/src/index.js';
const fixture = JSON.parse(readFileSync('host/targets/blue-pill-rp2350a.json', 'utf8'));
const probe = await CortexProbe.connect({serial: process.env.SERIAL});
const first = readFileSync('build/macro-example/counter-1.bin');
const second = readFileSync('build/macro-example/counter-2.bin');
async function run() {
  const id = await probe.macros.start({bindings: {input: fixture.pins.D0.probe}, hz: 10000, samples: 4096});
  for (;;) {
    const result = await probe.macros.poll(id);
    if (result.state === 'running') { await setTimeout(20); continue; }
    assert.equal(result.state, 'done');
    assert.equal(result.samplesProcessed, 4096);
    return {id, ...result};
  }
}
try {
  await probe.safety.observe(15000);
  await probe.macros.load(first);
  const a = await run();
  await probe.macros.replace(second);
  const b = await run();
  const corrupt = Buffer.from(second);
  corrupt[corrupt.length - 1] ^= 1;
  await assert.rejects(probe.macros.replace(corrupt), error => error instanceof ProbeError && error.status === 1);
  assert.equal((await probe.macros.inspect()).module.version, 2);
  const afterBadReplace = await run();
  assert.ok(a.id < b.id && b.id < afterBadReplace.id);
  assert.ok(Math.abs(a.result - 82) <= 2);
  assert.ok(Math.abs(b.result - 2 * a.result) <= 4);
  assert.ok(Math.abs(afterBadReplace.result - b.result) <= 4);
  console.log({a, b, afterBadReplace});
  await probe.macros.unload();
} finally { try { await probe.safety.release(); } finally { await probe.close(); } }
JS
```

## ABI and limits

- The Master SDK exposes `load`, `list`, `inspect`, `start`, `poll`, `send`, `stop`, `replace`, and `unload` through `probe.macros`. Obtain an observe lease first. `load` and `replace` install into the same inactive slot. A rejected commit leaves the old module unchanged. An interrupted upload does not install anything, and disconnect discards staged bytes. A later offset-zero upload starts over.
- The 64-byte little-endian manifest starts with `MAC1`, ABI `u16` (1), capability/access `u16` (1 = passive digital observe), load address `u32`, version `u32`, and two 16-byte NUL-padded names (identity and required endpoint). The last four `u32` fields are image length, even entry offset, maximum samples (1–4096), and image CRC-32. The rest of the file is at most 4096 bytes of executable code and read-only data. The CRC detects damage, not origin or safety.
- `inspect().loadAddress` is the executable slot for the running firmware build. The entry is Thumb Cortex-M33, soft-float AAPCS, with the signature in [module.h](../firmware/macro/module.h). There are no imports, relocations at load time, constructors, writable globals, or private heap. Use the 60 bytes of zeroed `context->state` for private run state; `context->result` is the latest outbound mailbox word. Use small automatic variables on the firmware's shared stack. Stack and per-call CPU use are not independently enforced.
- A start binds the manifest's endpoint name to one capture input from the fixture. Firmware validates the name, pin range and budget before atomically claiming the finite capture engine's GPIO observers, PIO, DMA and buffer. Capture is hardware-clocked; callbacks consume stored samples only after capture completes. `MACRO_SAMPLE` supplies a zero-based sample index and logical level on opaque handle `1`. `MACRO_BEGIN`, `MACRO_MESSAGE`, and `MACRO_END` use handle `0`. A callback may continue, finish, or fail. No module code is called on load, reconnect, or stop.
- Run IDs are scoped to one probe boot. `send` queues one inbound 32-bit word for an active run, and a second send before consumption reports conflict (no overwrite). `poll` reads the most recent 32-bit result, number of samples processed, and run status. It does not drain a queue. Stale IDs are rejected after replacement or a new run. Pending input is dropped at completion, stop or fault. Terminal status remains until a new start, replacement or unload.
- Firmware releases the capture on completion, cancellation, disconnect, observe expiry or capture fault, provided it regains control. A run has a two-second service deadline in addition to the observe lease. The ABI grants no output. Native code is **not sandboxed**; it can bypass the API, touch MMIO or memory, or stall the firmware. Neither a service deadline nor a host stop can preempt a stuck callback. This is not an independent hardware release guarantee for arbitrary native code.

## Profile A silicon acceptance, 2026-12-06

Probe `06CA3118C2203560`, RP2350 A2/QFN60, ran Master build `f39357a5dfed5af3665711aa`. The ROM reported unpartitioned flash and a 4 MiB size guess, matching the prior operator-confirmed capacity for this serial. The installer verified the full 4 MiB backup (`41c2c44401c28cb3ee145a6cb2dce649ab6fa4a47505898393e475324856aa3f`) and programmed readback. Its UF2 (`40ac63b03123d864742473271fa07f25042a0af77cbaa4c5a8b17b0175133821`) occupied `0x10000000` through `0x10010b00` exclusive. CDC, Tunnel, DAP and recovery-image promotion passed. The size was not remeasured by reading the flash chip's JEDEC/SFDP data.

The qualified `TIM1.CH1.PA8` route used the fixture descriptor's `D8` binding. STM32 TIM1 generated three PWM pulses in one-pulse mode, with `PSC=799`, `ARR=999`, `RCR=2`, and `CCR1=850` on the nominal 8 MHz timer clock. The probe remained passive. Raw PIO capture at 10 kHz over 4096 samples saw exactly six edges before explicit start (indices `825, 976, 1829, 1979, 2832, 2983`) and again with B inactive after reconnect (`830, 981, 1834, 1984, 2837, 2988`). Both windows began and ended low. The sample interval was nominally 100 us; these captures do not calibrate either clock or measure response latency.

| Run ID | Module revision | Expected result | Observed result | Samples |
| --- | --- | --- | --- | --- |
| 1 | A, one count per edge | 6 | 6 | 4096 |
| 2 | B, two counts per edge | 12 | 12 | 4096 |
| 3 | B after rejected corrupt upload | 12 | 12 | 4096 |

The SHA-256 digests of the separately linked and packaged revisions were `8c5eabd471252a0a9aac71418581b435c4f25ed3c531ed7a4268fa0b6f6d3b53` (A) and `115b88553a512ca19936d3bab5e0325e950b75253b9196c13a37c67ab17aba20` (B). All three runs completed on the same Master connection, and INFO returned the same build after each. Poll rejected the previous run after replacement and reconnect. No flash write or reboot was needed between revisions.

Postflight restored the target pin mode and TIM1 gates, verified the exact 6956-byte resident observer (`9f6693551c9402a870e25bb608e7eb7c26ee9b3343057d23c924d1ed8dd75375`), received fresh mailbox request/ack `4/4`, read `FLASH_CR=0x80`, and confirmed passive GPIO register state on the fixture routes. No STM32 flash was written. The verified installer ran 20 offline CTests and 113 host tests.

## Scheduled I/O candidate (not silicon-qualified)

The mixed GPIO lease can atomically claim distinct passive inputs and exclusive outputs. It prepares outputs only and does not replace the existing receiver checks. The pulse planner takes an input timestamp and a requested delay and duration in one microsecond clock domain. It rejects insufficient lead, conflicting endpoints, arithmetic overflow, and windows that cross either the run or board lease expiry. Planning does not change pin state.

ABI 2 adds a zero-padded output name at bytes 64–79, uses capability `3`, and interprets the sample budget as the maximum number of input edges. Append the output name to the packer arguments and start with `probe.macros.startTimed({input: {name, pin}, output: {name, pin}, durationMs, parameter})` in a cooperative Master SWD session. The backend verifies the selected STM32 receiver is locked as a digital input and STM32 flash is locked. It does not change the receiver configuration. ABI 1 keeps the same envelope, passive commands and event/context prefixes.

The two PIO state machines start in phase at 1 MHz. Input sampling occurs every four cycles. `MACRO_EDGE` reports the sampled level and the timestamp in microseconds from the run epoch. A set RXSTALL flag ends the run as `overflow`; it detects lost edges, but does not count them. `MACRO_MESSAGE` updates the ABI 2 run parameter before the next edge dispatched in the same service iteration.

During an `EDGE` or `MESSAGE` callback a module may set `pulse_at_us`, `pulse_width_us`, and `pulse_level` and return `MACRO_PULSE`. The runtime stages the request until return and checks run identity, the lease, and deadline before publishing. The pulse engine has one outstanding slot. Assertion times are `8 + 4n` microseconds and widths are `3 + 4n` microseconds; the configured admission lead is 32 us, not a measured shortest reliable response delay. The next `MACRO_OUTPUT` gives queued, invalid, late, busy, or denied. Late requests are not replayed or shifted. Master sees missed, rejected, and completed pulse counters; `MACRO_OUTPUT_DONE` reports return to high impedance. `startTimed` supports `output.openDrain`: the pad output value is forced low and a high request is invalid. A timer IRQ forces output-enable off and stops the pulse state machine at the run deadline or 250 us after callback entry, whichever comes first, plus IRQ latency. This assumes trusted native code leaves interrupts and the timer enabled. A hardware watchdog still resets the probe if foreground execution does not recover. The IRQ target is not a guarantee of passive electrical behavior during reset and boot.

Build Cortex-emu WASM with `node tools/cortex-emu/scripts/build.js`, then run
`node --test tests/macro_timed_sdk.test.mjs` with Arm GNU on `PATH`. Cortex-emu
boots the freestanding Cortex-M33 runner and executes the separately linked
module through the production Master dispatcher. The runner injects deterministic
backend events; it is not a model of RP2350 PIO or electrical behavior.

For qualification, use the existing Profile A descriptor to select a physically independent input and locked output receiver. Measure both signals on one independent timebase and use a known bias on the receiver to distinguish driven-low from high impedance. Record idle and loaded latency distributions, missed deadlines, and release on completion, stop, expiry, disconnect, and foreground stall. Do not expose drive to a native module until those checks pass. A stalled callback and native code deliberately reprogramming the PIO or clock are different failure modes; trusted native code is not isolated from those registers.

Profile A route check using the installed checkpoint 1 firmware: TIM1 CH1 generated the D8/PA8 stimulus and CH2 captured the rising edge indirectly from TI1. CH2 did not fire when PA8 was left in input mode. CH3 and CH4 captured rising and falling edges on D10/PA10 (TI3) on the same nominal 1 MHz counter. In one trial, PA8 captured at tick 20004 for compare value 20000, while locally driven PA10 transitions captured at 9267 and 15792; no overcapture was reported. These separate transitions qualify routing, not reaction latency. After switching PA10 to input, its internal pull-up set a high level, but the pull-down did not reliably restore low once charged. Do not count that pull-down as release evidence. A verified pull-up that recovers high after an active-low pulse can distinguish release from driven low; it still needs a timed live trial and a check that no queued pulses appear after release. The flash observer bytes matched after the route check and it acknowledged a fresh request.

Checkpoint 2 candidate `aea81a9b7aec1f5202c8e14a`, probe `06CA3118C2203560`: the independently linked module responded to D8 on open-drain D10. STM32 DMA buffered TIM1 CH2/CH3/CH4 at a nominal 1 us tick. The 502 us request produced 496–500 ticks (18 idle, 18 under repeated Master polls); the 902 us request produced 894–898 ticks (17 idle, 17 loaded), excluding the final idle pulse that was shortened by stop. Each group spanned four ticks. There were zero reported missed deadlines and capture overruns. No sub-tick timing was resolved. Idle and loaded each recorded 37 stimulus edges, including stimulus outside the active interval. See the [artifact hashes, replay instructions, and remaining controls](../evidence/stm32f103/macro-timed-aea81a9b.md).

Under the PA10 pull-up, normal completion canceled a queued pulse without an edge, and normal asserted completion released after 402 ticks. Master stop and CDC close produced no queued assertion and shortened asserted pulses to 2168 and 2158 ticks, respectively, versus a 7999 us request. The host initiating events were not independently timestamped; low-pulse width is an observable upper bound, not a measured command-to-release latency. The stalled asserted pulse first fell at 18501 and rose at 273, a difference of 1772 ticks modulo 20000; the separate capture streams do not record the exact wrap count. A second falling edge at 19931 and rising edge at 8322 were observed. Delayed low intervals also appeared in both stalled staged and stalled queued trials outside their original assertion windows. These are electrical observations, not proof of their source. Reset/boot pad behavior must be investigated before claiming fail-passive stall handling. Lease-expiry release is not qualified. The observer image matched, flash stayed locked, a fresh mailbox request was acknowledged, Master INFO matched, and all 16 HIL GPIOs returned passive.

## Explicit persistence (offline verified, silicon pending)

SRAM iteration is unchanged: `macros.load()`, `replace()`, `list()`, and
`unload()` do not write flash. In an idle Observe session, `macros.save()` saves
the currently loaded package, `listSaved()` inspects the saved package,
`restoreInactive()` installs it in SRAM without starting it, and `removeSaved()`
records its logical removal without unloading SRAM. Remove is not secure erase.
Boot does not load or start saved code. A new run always requires a separate
start and the existing permissions. Save and restore recheck package integrity,
ABI, profile and exact load address. If a later firmware moves the SRAM slot,
an incompatible saved package is rejected; rebuild it for the new address
rather than relocating or running the saved bytes.

[The Blackpill layout](../boards/rp2350-flash-layout.json) ends the application
at `0x101fc000` and assigns `0x101fc000` through `0x101fffff` to two independent
8 KiB slots. The noncurrent slot is erased and its payload verified before the
checksummed generation header is written. Booting after interruption leaves the
old generation or a fully valid new one. A valid empty generation is a removal
record. The verified 4 MiB backups for `06CA3118C2203560` have an identical
occupied sector at `0x103ff000` (SHA-256
`50df7a35862eecfbf0bd5bde63a62620f160c7e0ec0addc138a37f55210847b0`). Its ownership
is unknown: do not erase, program, or use that sector for storage.

Both supported installers reject UF2 payloads whose erase sectors cross the
application limit and rebuild touched sectors from verified readback. Recover
with the normal installer using `--firmware-image` and `--expected-build-id`
alongside its usual serial, profile, flash size and confirmation options. The
prebuilt image still passes admission and write verification and is not promoted
over last-known-good. Raw ROM or picotool writes do not enforce this policy.

The default build has persistence disabled. An experimental Blackpill build
requires `-DPROBE_MACRO_STORE_SERIAL=<serial>` and `PROBE_SYSTEM_WATCHDOG=OFF`;
its backend also verifies the running board's serial before exposing the store.
The CI candidate uses a placeholder serial and is not a release artifact.

For bench qualification only after approval, select `06CA3118C2203560` and take
a verified full 4 MiB readback before any write. Stop if the candidate range
contains unexplained data, the tail hash differs, or a validated original
recovery image is unavailable. Use the guarded installer for candidate and
recovery application writes below `0x101fc000`. Use Master in Observe to test
save, reboot without activation, restore inactive, replacement, and removal.
To check upgrade and recovery preservation, compare the saved-slot range before
and after each application install. To roll back the experiment, restore only
the four store sectors from the preflight backup, verify them byte-for-byte,
then reinstall the original verified application and confirm its identity and
passive pin postflight. Read and compare the occupied tail; never write it.
The archived original is build `aea81a9b7aec1f5202c8e14a`, UF2 SHA-256
`cbfe8ffa18409325a6a6ee48c4b2b4d2ac198a256983a8b306eeb1cf38f84494`.
Its archived preflash readback had an erased store range; this is not a
substitute for the fresh preflight.

## CI coverage

The published probe gate at `52c6f47` ran 17 CTests and 113 host package tests.
The three committed `probe_physical_*` tests are offline replays, not live bench
tests. `probe_stream_archive_import`, `probe_pinout_observer`, and
`probe_cpu_basic` require opt-in local inputs (`PROBE_STREAM_ARCHIVE`,
`PROBE_PINOUT_OBSERVER_IMAGE`, and `PROBE_CPU_BASIC_IMAGE`). With those inputs
and `probe_macro_store`, the cached native configuration registers 21 tests;
the clean gate registers 18. The checkpoint 2 standalone timed Master test
lives outside host package discovery and runs on Ubuntu and Windows in the
shared native/WASM job with Arm GNU and Cortex-emu. These offline checks do not change the timed
drive verdict or qualify flash writes on silicon.