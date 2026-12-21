# Hardware testing and calibration for agents

Use this runbook to start a Cortex-probe bench session from the repository root.

## Qualify a new target or architecture

1. Add the target to the Cortex-emu unified inventory with its architecture
   and separate Native C and WASM test scopes. State whether each suite exercises profile
   selection, core behavior, peripherals or replay of archived observations.
   Run `npm run matrix:generate` and `npm run test:matrix` in Cortex-emu.
2. Select a verified wiring map and persisted fixture policy. Record the
   reported part and revision, fixture wiring, probe build, runtime policy,
   host tool version, target image hash, nominal clock and test limits in
   the linked bench record. Start from passive pins and verify identity.
3. Use the same operation names for each native debug path. Begin with
   attach and identity, followed by protocol transfers and applicable
   register access, memory, halt, resume and step. Use a reserved scratch
   region for writes. Qualify breakpoints, flash and reset independently
   on fixtures authorized for each operation. Read back writes and record
   the exact verified range.
4. Exercise release and reconnect after normal completion, STOP,
   disconnect and lease expiry where the interface exposes them. Record
   the status, target execution state and actual probe pin ownership
   after cleanup. Preserve failed or blocked operations in the record.
5. Collect functional replay and timing as separate observations. Use
   the same firmware image or documented equivalent stimulus for replay.
   Record repetitions, mismatches and timeouts with their denominators.
   For timing record the clock source, resolution, uncertainty and
   overflow behavior. Absolute wire timing needs an independent capture.
6. Add the compact result to
   [probe qualification records](../evidence/probe-qualification.json)
   under the matching native path and target. Record each exercised
   operation as observed, limited, failed, blocked or inconclusive. The
   generator fills missing results as Open. Stage the reviewed emulator
   pin, then run `node scripts/coverage.cjs --write` and `--check`.
   The [generated report](probe-coverage-report.md) lists every indexed
   target and architecture, including those awaiting bench evidence.
It covers fixture identification, high-speed capture and stimulus, live
silicon versus Cortex-emu comparison, recovery, and coverage updates.
Read the root [repository guidelines](../AGENTS.md). Read the emulator’s
own guidelines before editing its checkout.

## Start here

1. Read the user’s latest fixture description and authorization. Record the
   probe board and serial, target part and package, supply and ground, signal
   mapping, series resistors and pull-ups, and any attached load or external
   driver. A runtime pinout describes the intended wiring. Use the actual
   fixture description to decide which runner and output mask apply.
2. Check both worktrees and the submodule pin. Preserve existing edits.
   Use the pinned emulator for reproducible replay. If asked to test a newer
   upstream revision, fetch and identify the exact commit before building.
   Record the old and new revisions and regenerate coverage from the intended
   staged pin after verification.
3. Identify the live probe and ask it for capabilities. Check the target
   identity through the fixture's debug transport before running a target-specific case. Select one probe
   explicitly. Resolve a target or pin-map mismatch before authorizing any
   output.
4. Run offline replay, then the fixture’s smoke test. Run the full matrix
   at the verified low rate before increasing speed. Batch the work into a
   named campaign with a functional baseline, boundary sweeps and held-out
   cases. Keep going through independent cases when one is blocked.
5. Verify cleanup and record which claims the results actually support.

```sh
git status --short
git submodule status tools/cortex-emu
git -C tools/cortex-emu status --short
git -C tools/cortex-emu rev-parse HEAD

node --version
arm-none-eabi-gcc --version
arm-none-eabi-objcopy --version
node host/cli/cortex-probe.js list
node host/cli/cortex-probe.js --serial "$serial" info
node host/cli/cortex-probe.js --serial "$serial" capabilities
```

Set `serial` to the verified device. Use Node 22, Arm GCC and objcopy for
the MM32 SRAM suite, and Clang and wasm-ld for the emulator WASM build.
Install host dependencies with `npm --prefix host ci` when needed. Use
`git submodule update --init tools/cortex-emu` on a fresh checkout. Avoid
running that command over a deliberate ahead or edited submodule checkout.

Record the runtime routes and pin state before a new policy. The following
command reads the probe only.

```sh
node --input-type=module - "$serial" <<'JS'
import { CortexProbe } from './host/src/index.js';
const probe = await CortexProbe.connect({ serial: process.argv[2] });
try {
    console.log(await probe.system.getPinout());
    console.log(await probe.system.getPinoutRoutes());
    console.log(await probe.system.getReceiverPolicy());
    for (let pin = 0; pin < 16; pin++) console.log(pin, await probe.gpio.status(pin));
} finally {
    await probe.close();
}
JS
```

## Choose a fixture and run

| Fixture | Start with | Use for |
| --- | --- | --- |
| MM32F0010A1T, TSSOP20, isolated 3.3 V harness | MM32 SRAM replay and the focused cases below | CPU, registers, timer and UART routes, receiver inputs, flash and timing |
| STM32F103C8 Profile A | Confirm the original A mapping and observer image | F103 characterization and the forward carrier fixture |
| STM32F103C8 Profile A2 | Confirm the A2 mapping, target UID and fixture image | Module input capture, feedback, and forward carrier tests |
| CH32V003F4P6, TSSOP20 | [Identify the WCH SWIO fixture and read its debug status](#ch32v003f4p6-quick-start) | Native WCH serial debug transport |
| N76E003AT20, TSSOP20 | [Apply the Nuvoton ICP fixture and verify DID and CID](n76e003-icp.md) | Native 8051 flash and CONFIG programming |
| Unwired RP2350 | Confirm an unwired board and inspect its capabilities | Native module lifecycle and loopback fixtures designated for use without a target |

Profile A2 moves GP11 from PB6 to PB1. Use the correct profile-specific
policy and fixture. A harness with a power stage, motor, external driver,
or a different supply needs its own qualified setup before reusing a test
that drives lines. Preserve SWD and any reset lines in all target pin writes.

### CH32V003F4P6 quick start

Use the standard `blackpill-connected` firmware. The fixture shares 3.3 V
and ground and connects RP2350 GP16 through 470 Ω to PD1/SWIO (pad 18).
GP22 connects to PD7/NRST (pad 4). The supplied fixture policy selects
WCH SWIO on GP16, enables Master and Ardulink, and maps GP0–GP15 for
capture. GP22 stays passive.

```sh
node host/cli/cortex-probe.js --serial "$serial" fixture host/targets/ch32v003-blackpill.json
node host/cli/cortex-probe.js --serial "$serial" swio-info
```

The `fixture` command applies the file immediately and saves it to probe
flash. Run `fixture` without a file to inspect the saved selection.
Switch to another verified fixture by applying its policy. Protocol,
interface, pinout and receiver-policy changes take effect on the running
firmware. A reboot restores the last saved policy and starts with passive
GPIOs and no active session. The smoke test checks the WCH serial
interface and Debug Module, then releases SWIO.

#### First-party flasher and GDB server

The native driver reads the active fixture policy for each connection,
uses its Master debugger interface, and matches the live target ID to an
adapter. CH32V003 Master SWIO and medium-density STM32F103 Arm SWD are
bench-qualified on their documented fixtures. The host SDK
exports `openDebugTarget(probe)` for scripted use. The caller owns the
USB connection and releases the debugger lease with `target.close()`.

```sh
node host/cli/cortex-probe.js --serial "$serial" debug-info
node host/cli/cortex-probe.js --serial "$serial" program firmware.bin --native
node host/cli/cortex-probe.js --serial "$serial" debug --native
gdb-multiarch firmware.elf -ex 'set osabi none' -ex 'target remote 127.0.0.1:3333'
```

The CLI programmer verifies the touched flash pages before resetting
the target. A raw image starts at main flash and fills any remainder of
its final erase page with `0xff`. The GDB server listens on loopback.
In GDB, use `monitor reset halt` to reset the target and halt it again.
Use `--gdb-port PORT` to select another port, and `--allow-flash` to
enable GDB `load`. Without that option the flash map is read-only. If
the client disconnects during programming, the driver finishes the
current controller operation, relocks flash, leaves the target halted,
and releases the pin lease. See the [native bench record](../evidence/ch32v003/native-debug.md).

#### Ardulink compatibility workflow

On Linux, build the bench-qualified minichlink with
`scripts/build-minichlink.sh`. The script needs Git, patch, make, a C
compiler, the libusb and libudev development packages, and local TCP
access for its offline regression. Set `MINICHLINK_SOURCE` to a local
ch32fun checkout containing the pinned revision to build offline. The
helper installs the binary at `build-deps/minichlink/minichlink`, which
the CLI uses automatically. Pass `--minichlink /path/to/minichlink` to
choose another copy. The CLI selects the Tunnel port from the probe
serial. Give `program` a raw binary for `0x08000000`. The CLI checks the
part, verifies the programmed bytes, and then reboots the target.

```sh
node host/cli/cortex-probe.js --serial "$serial" program firmware.bin
node host/cli/cortex-probe.js --serial "$serial" debug
# Open a second terminal for GDB.
gdb-multiarch firmware.elf -ex 'set osabi none' -ex 'target remote localhost:3333'
```

Tools can also connect directly using `minichlink -C ardulink -c "$tunnel"`.
Connect GDB to the port printed by minichlink, which is 3333 in the
qualified version.
Use `detach` in GDB before closing the debugger. To verify the release
on the bench, compare target activity before attach and after the
Tunnel closes. Read DMSTATUS for the running state, check GP16 is
passive, and check GP24 and GP25 are low. The
[GDB detach report](../evidence/ch32v003/gdb-detach.md) records the
before-and-after hardware test.
The [protocol reference](protocol.md) describes the two USB interfaces.
See the [CH32V003 bench results](../evidence/ch32v003/wch-swio.md) for the
qualified fixture and observed register values.
See the [CH32V003 AF and calibration campaign](../evidence/ch32v003/af-calibration.md)
for observed pin/selector routes, seeded tests, and remaining fixture needs.

### MM32F0010A1T quick start

The existing fixture uses 3.3 V, common ground and 470 Ω in series with
each signal. GP16 is SWDIO and GP17 is SWCLK. Verify the following map
against the connected target before a driven run. The data map name is
`mm32-tssop20`.

| Probe | Target | Package pad | Probe | Target | Package pad |
| --- | --- | ---: | --- | --- | ---: |
| GP0 | PA11 | 1 | GP8 | PA5 | 12 |
| GP1 | PA12 | 2 | GP9 | PA6 | 13 |
| GP2 | PA3 | 3 | GP10 | PA7 | 14 |
| GP3 | PB0 | 5 | GP11 | PA8 | 15 |
| GP4 | PB1 | 6 | GP12 | PA9 | 16 |
| GP5 | PA1 | 8 | GP13 | PA10 | 17 |
| GP6 | PA0 | 10 | GP14 | PA15 | 19 |
| GP7 | PA4 | 11 | GP15 | PA2 | 20 |

The runner checks CPUID `0x410cc200` and chip ID `0x8c4350d1`. Its standard
path starts SWD at 250 kHz. The prescaler case lowers it to 10 kHz because
the target clock can fall below the normal debug rate. The guarded input
runner uses the existing 2 MHz setup. Record actual retries and adaptive
clock reductions if making transport claims.

```sh
(cd tools/cortex-emu && node scripts/build.js)

# Offline replay. These commands do not connect to hardware.
node host/cli/mm32-sweep.js
node host/cli/mm32-input-sweep.js --replay

# One live SRAM signature before the batch.
node host/cli/mm32-sweep.js "$serial" --case=CPU

# Isolated SRAM matrix, mux captures, watchdogs, and six-sector HIL exercise.
node host/cli/mm32-sweep.js "$serial" --isolated-lines

# Probe-driven input matrix with receiver policies and GPIO locks.
node host/cli/mm32-input-sweep.js "$serial"
```

The target resets during the live tests and the normal SRAM runner installs
the documented runtime map in isolated mode. The input runner expects that
map, zero output grants and no existing receiver policy. Its normal exit
resets the target and removes the temporary routing grants and policy.
The HIL exercise uses captured PWM and host-lockstep motor feedback. It
provides no continuous control-loop timing qualification.

Run flash programming only with authorization for the physical target.
These cases require an erased final 1 KiB page and compare all 16 KiB
against pre-test readback after cleanup. Keep flash-writing cases explicit
so the ordinary SRAM batch does not cause flash wear.

```sh
node host/cli/mm32-sweep.js "$serial" --case=FLASHKEY
node host/cli/mm32-sweep.js "$serial" --case=FLASHCAL8
node host/cli/mm32-sweep.js "$serial" --case=FLASHCAL24
node host/cli/mm32-sweep.js "$serial" --case=FLASHCAL48
```

`FLASHKEY` checks the invalid-key fault without programming the array.
The calibration cases cover one page, including read widths and alias,
program completion, polling erase, status and relative timing. They do
not establish option-byte, mass-erase, protection, endurance or
power-interruption behavior. See the [MM32 evidence](mm32-sweep.md).

### STM32F103C8 quick start

Read the selected physical policy before running. For Profile A,
start with the [bench reproduction commands](profile-a-bench-20261205.md#reproduce).
The [carrier guide](profile-a-center-carrier.md) identifies Profile A and
A2 wiring, artifact requirements and known timing failures.

For A2, `modules/tests/profile-a2.mjs` takes the serial, the verified UID
in the expected word order, and an operation such as `capture`,
`feedback`, `stop` or `fault`. It expects the matching installed fixture.
The `program-a2.mjs` workflow writes target flash. Follow the [A2 module
instructions](modules.md#profile-a2-and-hardware-timestamps) when that
programming is authorized. The SWD throughput runner
`host/cli/swd-benchmark.js` expects the built F103 pinout observer.
Do not use it as an arbitrary-target benchmark.

After updating an A2 probe, apply
`host/targets/stm32f103-profile-a2-runtime.json` with the `fixture`
command to select Arm debug on GP16/17 and the D11/PB1 mapping.
The [A2 bench record](../evidence/stm32f103/profile-a2-native-debug-stress.md)
records native GDB, passive matrix, and CPU/APB/AHB stress results.

## High-speed measurement procedure

1. **Define the observable.** Record direction, route and AF, timer clock
   and prescaler, counter mode, trigger or time-zero reference, expected
   edges, and acceptance intervals. Pick cases for reset, positive
   stimulus, negative control, range endpoints and load or contention
   where relevant. Include an unrelated signal when qualifying reusable
   capture. Freeze acceptance limits and held-out vectors before fitting.
2. **Choose the timebase.** Use PIO/DMA capture or target timer capture for
   physical edges. Host time is suitable for job latency and throughput.
   Use hardware-paced stimulus for short pulses and report scheduled ticks
   and observed edges separately. Register readback, SysTick, timer CCR
   counts and a nominal oscillator setting all have different meanings.
3. **Choose rate and record length together.** Calculate the tick interval
   and capture duration using the returned sample rate. Sample fast enough
   that quantization is comfortably below the smallest decision margin.
   Capture enough complete cycles and leave a tail for the last required
   edge. Use packed capture or streaming when the finite buffer cannot
   hold the window. Verify advertised capabilities and request bounds in
   [the protocol](protocol.md) for the installed firmware. A nominal
   interface limit does not certify a rate on this fixture.
4. **Arm before stimulus.** Acquire the proper Observe or Cooperative
   session. For drive, establish routes and a current receiver policy
   that verifies target identity, input mode and hardware protection. Keep
   the grant and lease scoped to the exercised pins. Use the SDK and its
   existing resource ownership. When both sides can drive a line, define
   which side drives for each phase and when it releases.
5. **Raise one limit at a time.** Sweep carrier, sample rate, width, slew,
   clock divider, duty, pulse width, burst length or host drain load as
   separate axes before testing combinations. At each step verify achieved
   rate, complete edge counts, polarity, state and bounded timing. On
   streaming tests record sequence continuity, FIFO or DMA overflow and
   USB stalls. Preserve the first failure and repeat its neighboring
   passing and failing settings under the same conditions.
6. **Compare in the correct units.** Sample quantization gives a bracket
   for each edge. Account for both endpoints and for source/probe clock
   error, trigger alignment, and relative clock fitting. Keep the
   nominal-clock result when reporting a fitted comparison. If a valid
   interval overlaps an acceptance limit, mark it inconclusive. Use a
   calibrated independent reference for absolute timing claims. A
   measured throughput, software deadline, or successful replay alone
   cannot establish physical edge accuracy.

Use the existing host SDK to automate new cases. For passive hardware
capture prefer the bounded `probe.ioSession.capture` workflow used by
`host/cli/mm32-sweep.js`. For packed and continuous acquisitions use
`probe.capture` and `probe.captureStream` as supported by the installed
build. `host/cli/capture-stream-check.js` requires the specified Profile A
firmware build and is not a generic target test. For timed outputs use
the existing `probe.stimulus` interface or admitted Module backend.
Keep application logic and fixture maps outside shared operations.

## Failure handling and restoration

- Use `try/finally` around every session. Stop or cancel active capture,
  stimulus and Module runs. Verify release before removing a temporary
  Module or changing routes. Release GPIO and SWD reservations, clear
  temporary grants and policies, and restore the target’s intended
  boot or idle state. Avoid resetting it while stimulus still owns lines.
- Check every affected GPIO for output enable, driver and observer
  ownership after teardown. Verify the expected SWD routes and target
  response. If the run writes flash, verify the expected complete image
  or the fixture’s documented protected ranges and report the scope.
- On SWD transfer errors, retain diagnostics and the failing phase.
  Use the SDK’s bounded resynchronization and clock reduction. Slow SWD
  for core clock sweeps. Avoid blindly retrying failed writes or
  restarting a partially completed flash operation. Recheck target ID,
  halt state, scratch content and controller state before continuing.
- If the target loses SWD, stop driving and use a fixture-supported
  reset or power-control path if available and authorized. Report when
  manual intervention is the only recovery available. If the probe enters
  BOOTSEL, identify the same unit before loading the intended verified
  firmware. RP2350 and target flashing are separate operations.
- Keep the exact failure, the last verified state and the remaining work
  in the report. Continue unaffected offline checks or passive tests.

## Evidence, coverage, and completion

Use a fresh ignored directory under `build/` or an external scratch directory
for run logs and captures. For each distinct case retain:

- Target part, package and fixture revision, wiring and supply, probe
  profile and build, host and emulator revisions, exact toolchain and
  image hash, case ID, seed and reproducible command.
- Clock source, divisors, stimulus and sample settings, sample count,
  trigger, expected edges, capture resolution, measured uncertainty,
  raw observations or hashes, retries and cleanup result.
- Separate verdicts for native or WASM unit tests, physical behavior,
  silicon versus emulator agreement and timing. Use the recorded
  classifications in the [coverage specification](hardware-coverage.md).
  Count a distinct requirement once. Repeats and artifacts support its
  evidence and do not increase its denominator.

Keep compact fixtures used by durable tests. Update the emulator
inventory only for the behavior verified by live evidence and replay.
Keep physical-only evidence in the owning probe campaign. Regenerate
the capability header and README from the intended emulator pin.
Do not turn limited, inconclusive, blocked or untested modes into
passing coverage. Keep private workloads, proprietary images and
workstation paths out of shared changes.

```sh
(cd tools/cortex-emu && npm run matrix:generate && npm run test:matrix)
node scripts/ci.cjs native host
(cd tools/cortex-emu && npm run test:skip-build && npm run test:differential:skip-build)
node --test scripts/coverage.test.cjs
# Stage the intended tools/cortex-emu pin before generating the README.
node scripts/coverage.cjs --write
node scripts/coverage.cjs --check
git diff --check
```

For a probe firmware change, use Pico SDK 2.2.0 with TinyUSB initialized
and run `node scripts/ci.cjs firmware` with `PICO_SDK_PATH` set. Build for
the actual fixture profile. Firmware build success does not authorize or
verify flashing. Use [the RP2350 installer](../host/cli/install.js) and its
readback workflow when probe flashing is part of the task. Use the
fixture-specific target programmer for target flash.

Commit only a major verified batch. Finish and verify the emulator
commit first when it changed, then record the parent pin separately.
Include commands, outcomes, remaining gaps, and restoration status in
the milestone report. Push only when authorized.

### GP16 and GP17 runtime roles

On the standard Blackpill runtime firmware, use 18 pad entries to include
GP16 and GP17 in the fixture's GPIO map. Set an unused pad entry to zero.
Move or disable the debug route before assigning its pins to HIL or
capture. JTAG reserves GP16–GP19 whenever enabled.

With those pins mapped, capture both inputs or bind them by GPIO number
in a Module plan:

```sh
node host/cli/cortex-probe.js --serial "$serial" capture --mask 0x30000 --vcd capture.vcd
```

For a standalone UART0 Tunnel on the same pair, leave the pins out of the
GPIO map and apply this fixture. Connect GP16 to the target's RX and GP17
to its TX at 3.3 V, with a common ground.

```json
{
  "protocol": "disabled",
  "interfaces": [],
  "uart": { "tx": 16, "rx": 17 }
}
```

Open the probe's Tunnel port in the serial uploader and select the target
bootloader's line coding. DTR opens the UART lease. Reset and boot-mode
entry remain board-specific. Native USB DFU uses the target's USB interface.
Changing roles uses the same saved fixture command as SWIO.
