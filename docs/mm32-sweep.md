# MM32F0010A1T silicon comparison

Build Cortex-emu with `(cd tools/cortex-emu && bash wasm/build.sh)`.
Run `node host/cli/mm32-sweep.js` for offline regression with Arm GCC
and objcopy. Add the probe serial as the sole argument for destructive
SRAM execution on the isolated 3.3 V fixture. The runner halts and resets
the target for each case, overwrites SRAM, then resets back to flash.
It checks CPUID and chip ID. The caller selects the fixture by serial.

The 2026-12-14 run compared ten programs on Cortex-M0 silicon and WASM.
Both used the same bytes at 0x20000100 with vectors below, a 128-byte
mailbox at 0x20000600 and initial stack pointer 0x20000800. Each row of
host/tests/mm32-silicon.json stores hexadecimal words with trailing
zeros omitted. Word 31 must contain 1234cafe. Seeded cases use xorshift32
with seed 0x02350a17. Checksums can hide collisions.

| Case | Silicon and replay agreement |
| --- | --- |
| CPU | Eight checkpoints across 100000 operand pairs and twelve operations |
| FLAGS | 65536 cases per instruction for ADC, SBC, ROR, ASR, LSL and LSR, including NZCV |
| IRQ and NEST | IRQ0 and IRQ1 in all 16 priority pairs, simultaneous and nested. Six nested pairs preempted |
| SYSTICK | Twelve reloads from zero to 2047, COUNTFLAG after disable, VAL read and two CTRL reads |
| TIMER and EVENTS | TIM1, TIM3 and TIM14 wrap flags, all 256 low-byte event combinations per timer, trigger counter retention, TIM1 event bit 16 |
| GPIO | 4096 ODR, BSRR and BRR sequences per port plus all PB0/PB1 simultaneous set and clear combinations. CRC accumulated the same inputs |
| ADC | Eight single programmable slots, completion and channel tags. Conversion values excluded |
| BUS | Four reset reads each on UART1, UART2, SPI1 and I2C1. Writes at ADC offset 0x0c read zero and did not initiate a mask scan |

A separate halted-core SWD pin walk used one high then one low on each
line. RP2350 GPIO status matched all 512 settled bit observations. GP0
through GP15 connected through 470 ohms to PA11, PA12, PA3, PB0, PB1,
PA1, PA0, PA4, PA5, PA6, PA7, PA8, PA9, PA10, PA15 and PA2 respectively.
GP16 and GP17 carried SWDIO and SWCLK.

These comparisons establish functional behavior on one device. Absolute
timing, edge skew, input thresholds, ADC linearity, serial traffic,
watchdog resets, low-power transitions and flash programming remain
unqualified. Reset-register observations do not specify subsequent
serial state transitions. No flash or option bytes were programmed.
