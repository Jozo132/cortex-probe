# MM32F0010A1T silicon comparison

Build Cortex-emu with `(cd tools/cortex-emu && bash wasm/build.sh)`.
Run `node host/cli/mm32-sweep.js` for offline regression with Arm GCC
and objcopy. Add the probe serial as the first argument for destructive
SRAM execution on the isolated 3.3 V fixture. The runner halts and resets
the target for each case, overwrites SRAM, then resets back to flash.
It checks CPUID and chip ID. The caller selects the fixture by serial.

The 2026-12-14 run compared eleven programs on Cortex-M0 silicon and WASM.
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
| WAKE | WFI followed by one SysTick handler and return |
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

## Additional silicon cases

The serial-number run also checks reset flags after independent and
window watchdog expiration under reset vector catch. The observed flags
were 0x20000000 and 0x40000000 respectively in the watchdog field.
These are silicon-only checks. WFI wakeup does not establish sleep current
or deep sleep behavior.

Use `node host/cli/mm32-sweep.js SERIAL --isolated-lines` only with the
isolated wiring above. This selects the TSSOP20 map on the probe and leaves
that map selected. The target drives pins including push-pull PA0 and PA1
for an address-only exercise. Disconnect external devices first. The runner
checks for passive probe pins and zero output grants. The SRAM cases arm
the independent watchdog before mux changes, preserve PA13 and PA14,
and disable reset catch before starting. During capture the host releases
SWD and retries attachment for up to eight seconds after observation.
Recovery depends on the watchdog clock and working reset circuitry.

On 2026-12-14 each capture returned 4096 samples at 1 MHz. The sample
interval was 1 µs. A transition is bracketed by adjacent samples, so
interval quantization contributes up to one sample in either direction.
The probe clock lacks independent calibration. A timeout, overflow or
incomplete window fails the acquisition. The checks are functional smoke
tests. Treat absolute timing limits within that uncertainty as inconclusive.

| Path | Observed on the isolated fixture |
| --- | --- |
| UART1 PA12 and UART2 PA1 | Repeated 0x55 stimulus, alternating edges 50–51 µs apart |
| SPI1 PA5 and PA6 | Decoded 0x55 on eight rising clock edges |
| I2C1 PA0 and PA1 | Decoded 0xa2 and NACK with push-pull. Open-drain stalled without pull-ups |
| TIM3 PA8 | Period 200–201 µs and high time 50–51 µs |
| ADC | All eight channels read 0 low and 4076–4089 high on the final run using their GPIO drivers |

A separate SRAM flash test checked that the final KiB was erased,
programmed 0x5aa5 at 0x08003ffc, verified 0xffff5aa5 after reset, and
issued page erase at that address. Both operations returned status 0x20.
The final full flash SHA-256 matched the pre-campaign value. This
one-off destructive test is excluded from normal replay.

Remaining limits include calibrated time and voltage, analog linearity,
serial reception, acknowledged open-drain transfers, flash endurance,
deep sleep and emulator parity for the physical-only cases.
