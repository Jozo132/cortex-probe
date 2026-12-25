# STM32F103C8 SRAM peripheral campaign

Profile A2, 2026-12-25. [Physical observations](../evidence/stm32f103/peripheral-sram-20261225.json)
and [offline test](../host/tests/f103-peripheral-sram.test.js). The test builds
[the SRAM image](../targets/stm32f103c8/experiments/peripheral-sram.c)
with Arm GCC 13.2.1, verifies the binary digest before using PC annotations,
and runs the linked ELF in the pinned emulator.

```sh
(cd tools/cortex-emu && CLANG=/usr/bin/clang WASM_LD=/usr/bin/wasm-ld node scripts/build.js)
node --test host/tests/f103-peripheral-sram.test.js
```

Check for five passing tests and zero skips. Other compiler versions require a
new image digest and review of each loop header against the disassembly.

## Physical procedure

Follow the [bench runbook](hardware-testing-runbook.md). Use Master SWD on
GP16/17, unchanged A2 runtime policy, passive probe data pins and the UID
in the evidence. The target reported 128 KiB. Only the first 64 KiB was
used. No backup or firmware restoration was performed.

1. Reset under vector catch, clear catch, verify reset clock settings and
   load the word-aligned SRAM binary at `0x20000000` with readback.
2. Zero 512 bytes at `0x20003000`. Smoke with this mailbox first. For the
   programming case only, verify all 1024 bytes at `0x0800fc00` are erased
   and write that page address to mailbox word 3. This authorizes one
   halfword program followed by a page erase. Never use a populated page.
3. Set VTOR to the SRAM base, load SP and PC from the vectors, set Thumb
   state and resume. The target enables no GPIO outputs. Wait 10 ms for
   smoke or 60 ms for the programming case, then poll word 0 for
   `0xf103a203` up to 20 times at 5 ms intervals. Halt on timeout.
4. Read the mailbox and verify the full erased page and controller lock
   after programming. Check passive data pins, release SWD and leave the
   target executing the SRAM idle loop. The next reset boots installed Flash.

Words 4–67 contain 16 frames ordered by CPHA, CPOL, LSBFIRST and DFF
from low to high mode bits. Words 68–99 cover ADC2 sample time codes 0–7.
Each group contains status, elapsed cycles, data and status after reading.
Words 100–106 cover Flash, 108–112 SPI2 DMA, and 116–122 simultaneous ADC.
The digest covers 85 little-endian words after excluding DWT deltas and
uncontrolled analog codes. Check ADC2 against the upper half of ADC1 DR
separately. Floating MISO read zero in this campaign. No serial bit value
or voltage accuracy is qualified.

## Results and limits

Six runs (three initial and three held out) had identical status and DWT
windows. A separate smoke and programming confirmation reproduced the
applicable checks. Native and WASM agreed on all 123 words using identical
synthetic inputs. [Timing comparison](../tools/cortex-emu/docs/stm32f103-timing.md)
records the differences. No pin stream was captured. The DWT windows fit
in 32 bits and include software polling overhead.

| Routine | Calls | Maximum emulated routine cycles | Conditional bound per call |
| --- | ---: | ---: | ---: |
| SPI2 frame | 16 | 351 | 4341 |
| SPI2 DMA | 1 | 395 | 4638 |
| ADC2 sample | 8 | 576 | 4207 |
| ADC pair | 1 | 1150 | 35651 |
| Flash test | 1 | 320699 | 3163945 |

WCET includes the documented poll limits. The RTA regression groups calls
by routine, releases the five groups synchronously at an assumed common
period and uses fixed priorities in table order. Its conditional minimum
common period is 3,307,346 cycles. This synthetic boundary excludes startup,
interrupts, external blocking and scheduler overhead. Real task release
periods, deadlines and interference are unknown. No deployed schedule or
absolute peripheral timing is qualified.

## Separate timing validation

[Latency image](../targets/stm32f103c8/experiments/peripheral-latency.c) and
[observations](../evidence/stm32f103/peripheral-latency-20261225.json)
use the same linker and startup procedure. Apply the recorded CFGR before
resuming from reset catch. Flash is untouched. Build with and without
`-DHELD_OUT`. Each setting has three independent reset runs. A pair of
values in the evidence is the inclusive range over those runs. Each record
starting at word 4 gives elapsed cycles, poll count and final status.
Words 4 through 15 are fixed-loop controls. Words 16 through 39 cover ADC2
and words 40 through 57 cover SPI2 DMA at BR codes 0 through 5.

The original APB1 /2 validation failed and was used for calibration.
A new image with reversed sample order and mode 2 LSB-first transfers
passed 96 ADC2 and 72 DMA windows across twelve held-out runs. The test
includes a DWT tick of resolution in the 22 and 20 cycle limits. The
fixed-count baseline slope agrees, with an eight-cycle startup difference.
The new two-group RTA scenario has a conditional common-period boundary
of 120,338 cycles (eight conversions and six transfers). It excludes
setup, idle and actual preemption costs.

## Next captures before wiring changes

Keep the pin map fixed. Use isolated SRAM cases and fresh held-out inputs.
Retain only compact observations tied to the exact image and conditions.

| Case | Stimulus | Required observation |
| --- | --- | --- |
| SPI2 | Sweep APB1 /1, /2, /4 and BR, queue two frames, with and without DMA contention | Timestamp TXE, RXNE, BSY, IRQ36, DMA TC and DR/SR overrun clearing separately |
| ADC2 | Vary ADCPRE, scan lengths, TIM3 trigger and simultaneous mode | Capture calibration latency, EOC, IRQ18, DMA publication and trigger-to-completion intervals |
| Flash | Repeat scratch-page operations from SRAM with HSI enabled at qualified HCLK settings | Bracket BSY with last-busy and first-ready DWT samples, check EOP and IRQ4. Retain datasheet limits |
| Thumb-2 | Seeded instruction families missing from the decoder inventory | Compare registers, flags, memory, faults and DWT deltas with an independent oracle |
| PWR | Bounded sleep with a timer wake source | Capture wake source and latency. Defer standby |

Require bounded completion, measured uncertainty and no unexplained
underestimates in the intended timing envelope before changing wiring.
Classify intervals crossing an acceptance threshold as inconclusive.
Recheck WCET and fixed-priority RTA against the intended workload with
explicit release, blocking and deadline assumptions.

## CAN1 internal loopback

The [CAN image](../targets/stm32f103c8/experiments/can-loopback.c) runs in
silent loopback without GPIO routing. [Nine runs](../evidence/stm32f103/can-loopback-20261225.json)
at APB1 /1, /2 and /4 matched all 64 non-timing words per run. These
exercise three transmit mailboxes, standard and extended identifiers, a
rejected ID, two 32-bit mask filters, both receive FIFOs, pending IRQs,
overrun, release order and reset. List mode and locked FIFO are unit-tested.

The original pre-transmission INAK wait timed out. An earlier APB1 /4 run
also saw a transient count of two on the third send. The final image logs
MSR, queues the first transmission, checks INAK again, and polls each FIFO
count explicitly. Startup and precise FIFO publication timing remain open.
The four DWT windows per run differ by up to 101 cycles. The conditional
41,591-cycle frame routine bound covers those windows. The RTA test covers
a single isolated frame job. No pin, external bus, error confinement or
arbitration claims follow from internal loopback.

## Watchdog resets

The [watchdog image](../targets/stm32f103c8/experiments/watchdog-sram.c)
selects mode 1, 2 or 3 via SRAM at 0x20003004. Clear the output area
before each trial and catch system reset with DEMCR.VC_CORERESET.
Read nine retained words from 0x20003000 and RCC_CSR before startup.
[All 27 trials](../evidence/stm32f103/watchdog-sram-20261225.json)
matched the modeled non-timing words and reset causes at APB1 /1, /2
and /4. Mode 1 polled EWIF, observed IRQ0 pending, cleared EWIF and
expired. Mode 2 refreshed too early. Both recorded 0x44000000.
Mode 3 expired after an independent reload and recorded 0x24000000.

The window warning was observed after 12,309, 24,619 and 49,205 cycles.
The emulator was early by 10, 32 and 42 cycles respectively. The last
independent watchdog timestamp published before reset ranged from
49,567 to 49,611 cycles against 51,167 modeled at nominal 40 kHz.
These are lower observations of elapsed time. LSI variation and register
synchronization remain unqualified.

The mode 1 routine includes an 8,192-iteration poll limit. Its conditional
180,504-cycle response exceeds even the full four-tick reset budget at
each divider. Isolated RTA therefore cannot certify timely completion.
No IRQ handler was dispatched. Modes 2 and 3 reset during execution
and supply no completed routine bound.
