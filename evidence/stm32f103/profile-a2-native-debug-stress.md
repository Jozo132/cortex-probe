# Profile A2 first-party debug and CPU/bus stress

2026-12-20. Probe `06CA3118C2203560` on the Profile A2 470 Ω
harness. STM32 device ID `0x20036410`, Cortex-M3 CPUID `0x411fc231`,
UID bytes `1f0037000831343039303142`. The flash-size register reported
128 KiB. The flash test was confined to the first 64 KiB.

The connected RP2350 was upgraded from `io-tx7` to
`a2-native-7604b88` on `blackpill-connected`. The serial-specific
installer verified flash readback, both CDC interfaces, Tunnel loopback,
CMSIS-DAP identification and passive startup GPIO. UF2 SHA-256
`27d2bccfb8478a98bd7dc306915a8bf903f22d84820ecabe8053b35a4e21a483`.
The [A2 runtime fixture](../../host/targets/stm32f103-profile-a2-runtime.json)
selected Arm SWD on GP16/17 with zero output grants and survived a
probe reboot. GP11 maps to PB1, LQFP48 pad 19.
[ST package pinout](https://www.st.com/resource/en/datasheet/stm32f103c8.pdf#page=26)

## Debug and flash

First-party Master SWD read the part, flash geometry, PC, SP and xPSR.
GDB 15.1 wrote and read an SRAM instruction sequence, then hardware
single-stepped from `0x20002800` to `0x20002802` and `0x20002804`.
GDB accepted the `vCont` action list and used `vCont;s:1;c`. A separate
GDB run loaded 64 bytes with RSP flash packets into the initially
erased page at `0x0800fc00`. Independent native readback matched the
bytes and verified the remaining page bytes and flash-controller lock.
The scratch page was erased again. The first 64 KiB matched the
pre-test SHA-256
`089b315d653083fb7258e05357e2fcac2961dbcde78b165ea8380569363a82c5`.
The installed mirror application reported mailbox `0xa2cafe0b` and
was running after reset and detach. GP16–GP19 and GP22 were passive.
GP24 and GP25 were low.

## CPU, APB and AHB

The same 736-byte SRAM payload was linked at `0x20002800` with
Arm GCC 13.2.1 using `-mcpu=cortex-m3 -mthumb -O2`. Binary SHA-256
`410b6d2dc4a0865cc71993663a4e38b70eca5b52cc581053d8ddbc459340107a`.
Cortex-emu WASM replay used pinned revision `38c296b`. A separate
JavaScript integer and byte-array reference computed the expected
signatures with seeds `0x00000001`, `0xdeadbeef`, `0x92e5a041`,
and `0xc0ffee12`.

| Domain | Cases | Silicon / WASM agreement with reference |
| --- | ---: | --- |
| CPU ADD flags, rotate, 32×32-to-64 multiply | 16,384 vectors | All four signatures matched |
| APB1 TIM2 PSC, ARR and CCR1 writes and reads | 16,384 iterations | All four signatures matched |
| APB2 TIM1 PSC, ARR and CCR1 writes and reads | 16,384 iterations | All four signatures matched |
| AHB SRAM mixed byte, halfword and word access | 16,384 iterations | All four signatures matched |
| AHB DMA1 SRAM-to-SRAM, 1–64 elements of 8/16/32 bits | 512 transfers | All four signatures matched, zero error or timeout cases |

DWT cycles for the whole workload were 1,077,626–1,082,372 on silicon
and 739,955–744,483 in the original WASM replay. The model was about
31% below the silicon counts across the combined CPU, MMIO and DMA
workload. The APB result covers register round trips.

A follow-up on the same fixture captured 144 DWT windows of SRAM CPU,
SRAM data, and timer APB activity at nominal 64 MHz HCLK. The probes used
32, 65 and 128 repetitions per window and left the installed target
firmware running afterward. Cortex-emu now accounts for the measured
sustained TIM1/TIM2 aligned word costs at the tested APB dividers.
Same-image replay kept all functional signatures and counted
887,411–891,939 cycles, about 18% below silicon. WCET reports carry
the partial calibration scope. The isolated timing payload SHA-256
was `8d19bd859a7b04b697ecdfdeb2c0dc863ef41e7266e9c2ac9d2d40946e9f30ba`.
[Cortex-emu calibration and WCET scope](https://github.com/Jozo132/cortex-emu/blob/eba558d1c3c8037497d9a5d872e6ded30a0c6f52/docs/stm32f103-timing.md)

## Execution timing and held-out replay

The next bench pass captured 1,220 DWT windows covering instruction
fetch, aligned data access, SRAM exceptions and concurrent DMA.
The eight held-out seeds and the original four matched their
independent functional reference in silicon and WASM. The combined
replay covered 49,152 vectors per CPU or bus group and 1,536 DMA
transfers. The calibrated WASM cycle counts were 1.461–1.475% below
silicon across the 12 runs. Measured SRAM exception markers replayed
within three cycles.

The timing model remains partially calibrated. In the concurrent
DMA test the silicon SRAM load window rose from 202 to 297 cycles.
WASM reported 262 cycles with DMA idle or active. Prefetch-enabled
Flash also showed remaining undercounts for certain wide instructions
and line-crossing branches. The strict WCET calibration check
continues to reject the model.

A second SRAM-only sweep recorded 100 more DWT windows. It varied DMA
element width and count and added dependent SRAM reads and SRAM stores.
For 128 DMA elements, the dependent-read window grew from 266 to
394 cycles on silicon. The emulator reported 262 cycles in both
conditions. Each active transfer's destination bytes were checked.
[Execution timing and replay evidence](https://github.com/Jozo132/cortex-emu/blob/0ea0df7da5de6b92e6e79c5bdbf2c90afa81872f/docs/stm32f103-timing.md)

The Flash timing payload occupied three initially erased target pages.
The bench erased those pages after the run, verified the first 64 KiB
against the pre-test hash, and reset the target to the installed mirror
application with mailbox `0xa2cafe0b`.

## DMA arbitration and Flash prefetch follow-up

The next campaign recorded 906 additional DWT windows. Flash tests
varied wait states, instruction widths and branch placements. Their
WASM replay was within three cycles of silicon. SRAM DMA tests varied
HCLK between 8 and 64 MHz, element width, transfer count and CPU
traffic. With 128 elements configured, dependent SRAM loads took 394
cycles on silicon and 390 in WASM. Both had 84 elements remaining in
the timed window. The sustained-store case measured 371 and 366
cycles respectively, with 86 and 87 elements remaining.

The eight live stress seeds matched their reference and WASM
signatures. WASM whole-workload timing was 1.526–1.547% below silicon.
One mixed dependent-load and ALU window measured 205 cycles on silicon
and 173 in WASM. The strict 100 µs deadline check continued to reject
the partial calibration. Scratch Flash was erased and checked against
the pre-test hash. Final native SWD inspection confirmed that the
installed application was running and GP16, GP17 and GP22 were passive.
[Follow-up timing model and measurements](https://github.com/Jozo132/cortex-emu/blob/5b663fff9a19f16d462ee0f32ec269c7b2ebb7f9/docs/stm32f103-timing.md)

## Paired SRAM and Flash execution

The residency campaign recorded 360 mixed DMA windows across SRAM
and Flash instruction placements and 16 repeated windows from
byte-identical code linked for each residency. The target operated
at 8, 32 and 64 MHz across the campaign. Flash scratch pages were
erased after use and the first 64 KiB matched the pre-test hash.

The earlier 205-cycle SRAM load/ALU window now replays in 201 cycles.
The idle control differs by the same four cycles, so the 83-cycle
DMA increment and final DMA count agree. The byte-identical Flash
routine measured 148 cycles in both silicon and WASM. The SRAM
variant measured 154 cycles on silicon and 173 in WASM. The 12 live
stress seeds matched functionally, with cycle counts 1.526–1.552%
below silicon in WASM.

Both qualification ELFs were analyzed with strict WCET and a 100 µs
deadline at 8 MHz. Each completed analysis without faults or
unresolved paths. Strict verification rejected the partial timing
calibration for both. The installed mirror firmware was running
after cleanup and GP16, GP17 and GP22 were passive.
[Residency timing and WCET evidence](https://github.com/Jozo132/cortex-emu/blob/4a6b917ff920a897182c83c3294f4e6221aa02a3/docs/stm32f103-timing.md#sram-and-flash-code-residency)

## Passive matrix and offline suites

The transition counter was rebuilt for the upgraded firmware's reported
module slot. The existing seed `2917185653` A2 matrix completed 600
observations and processed 535,860 samples on D11/PB1 and D10/PA10.
All windows returned their requested sample counts and in-range
transition values. Both inputs stayed quiet during the observations.
This exercised capture and module lifecycle across the seeded
configurations.

The pinned emulator's `npm run test:skip-build` and
`npm run test:differential:skip-build` passed using LLVM 21.1.8.
The generated inventory covers 18 profiles across 3 architectures.
Five existing STM32F401 hardware comparison cases remained marked TODO.
