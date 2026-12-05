# Native Macro Programs (ABI 1)

Build a trusted C module separately from the RP2350 probe firmware, upload it over Master, and explicitly start it. ABI 1 has a single volatile slot and one passive digital endpoint. There is no output service, hardware event-to-output path, or flash persistence. The Cortex-emu and WASM builds are not involved.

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