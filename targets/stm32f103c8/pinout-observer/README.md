# STM32F103C8 Pinout Observer

This target firmware configures PA0-PA10, PB0 and PB6-PB9 as floating inputs and snapshots their input registers into SRAM. It does not drive those pins, change PA13-PA15 or PB3, or control NRST. Other board circuitry and prior firmware behavior remain outside its control. Do not program or run it until the debug wiring, power and target identity are established and a safe programming path is available.

The six 32-bit words at `0x20000000` are magic `0x4350504f`, protocol version `1`, request, acknowledgement, GPIOA IDR and GPIOB IDR. After checking magic and version, write a new request value different from the acknowledgement, wait for the matching acknowledgement, and read the two snapshots before issuing another request. Start with a nonzero request. Inputs are sampled sequentially, not simultaneously. A snapshot is not independent proof of wiring: compare it with a known, safely applied stimulus and retain the actual target register values. PA13/PA14 debug wiring, PA15, PB3, NRST, ground, supply and shorts need separate verification.

From the Cortex-probe repository root, using the existing local Wicro and Cortex-emu checkouts:

```sh
node ../wicro/packages/wicro/bin/wicro.js build --project=targets/stm32f103c8/pinout-observer --offline --json
cmake -S ../cortex-emu -B build/cortex-emu -G Ninja
cmake --build build/cortex-emu --target cortex_emu
cc -std=c99 -Wall -Wextra -Werror -pedantic -UNDEBUG -I../cortex-emu/include tests/test_pinout_observer.c build/cortex-emu/libcortex_emu.a -o build/test-pinout-observer
build/test-pinout-observer targets/stm32f103c8/pinout-observer/.wicro/build/firmware.bin
```

The offline Wicro build requires its compiler to have been cached already. The Cortex-emu test supplies synthetic inputs and checks the mailbox and GPIO configuration; it is not silicon, SWD, timing, power, or physical pinout validation. Neither the build nor the test programs a target. Cortex-probe currently has no physical SWD transport, and its DAP interface refuses connections.