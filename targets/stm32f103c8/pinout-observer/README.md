# STM32F103C8 Pinout Observer

This target firmware configures PA0-PA10, PB0 and PB6-PB9 as floating inputs and snapshots their input registers into SRAM. It does not drive those pins, change PA13-PA15 or PB3, or control NRST. Other board circuitry and prior firmware behavior remain outside its control. Do not program or run it until the debug wiring, power and target identity are established and a safe programming path is available.

The six 32-bit words at `0x20000000` are magic `0x4350504f`, protocol version `1`, request, acknowledgement, GPIOA IDR and GPIOB IDR. After checking magic and version, write a new request value different from the acknowledgement, wait for the matching acknowledgement, and read the two snapshots before issuing another request. Start with a nonzero request. Inputs are sampled sequentially, not simultaneously. A snapshot is not independent proof of wiring: compare it with a known, safely applied stimulus and retain the actual target register values. PA13/PA14 debug wiring, PA15, PB3, NRST, ground, supply and shorts need separate verification.

`node host/cli/cortex-probe.js pinout-walk PATH` compares recorded snapshots offline. Its JSON input has `schemaVersion: 1`, `source` (`physical` or `synthetic`), `profile`, and `observations`. Provide one observation for each `D0` through `D15` with `signal`, numeric `probe`, and `low` and `high` objects each containing raw numeric `gpioA` and `gpioB` 16-bit IDR values. Each observation must show its expected target pin low and high respectively, with no change in any other mapped data input. The command reports structural and data-response failures, but neither collects the readings nor proves physical provenance, direction safety, debug/reset wiring or electrical safety; it cannot authorize target operations.

From the Cortex-probe repository root, using the existing local Wicro and Cortex-emu checkouts:

```sh
node ../wicro/packages/wicro/bin/wicro.js build --project=targets/stm32f103c8/pinout-observer --offline --json
cmake -S ../cortex-emu -B build/cortex-emu -G Ninja
cmake --build build/cortex-emu --target cortex_emu
cmake -S tests -B build-tests -DPROBE_CORTEX_EMU_INCLUDE="$PWD/../cortex-emu/include" \
	-DPROBE_CORTEX_EMU_LIBRARY="$PWD/build/cortex-emu/libcortex_emu.a" \
	-DPROBE_PINOUT_OBSERVER_IMAGE="$PWD/targets/stm32f103c8/pinout-observer/.wicro/build/firmware.bin"
cmake --build build-tests
ctest --test-dir build-tests --output-on-failure
```

The offline Wicro build requires its compiler to have been cached already. The Cortex-emu test supplies synthetic inputs and checks the mailbox and GPIO configuration; it is not silicon, SWD, timing, power, or physical pinout validation. Neither the build nor the test programs a target. Cortex-probe currently has no physical SWD transport, and its DAP interface refuses connections.