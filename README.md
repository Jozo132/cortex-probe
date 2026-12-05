# Cortex-probe

Cortex-probe is an open-source RP2350A instrument for embedded development and reproducible silicon characterization. It implements a Master USB protocol, software Tunnel loopback, finite passive PIO/DMA capture, and connected-profile SWD through Master or CMSIS-DAP v2.

## Build and install

Use CMake 3.20+, Ninja, an Arm bare-metal GCC with Newlib and the C++ runtime, and the official Pico SDK with its TinyUSB submodule initialized. The initial local build used Pico SDK 2.2.0, TinyUSB 0.18.0, CMake 3.28.3 and Arm GCC 13.2.1. The SDK can build/fetch `picotool` for generation of UF2 output; supply a matching SDK-supported installation for offline builds.

All firmware configurations share the SDK checkout and default to `build-deps` for the SDK's `picotool` cache, rather than downloading a copy per build directory. Set `PICOTOOL_FETCH_FROM_GIT_PATH` in CMake or the environment to share a different cache, including across projects; an explicitly installed `picotool` package is also supported by the SDK. Populate a new shared cache once before running concurrent first builds. For offline configuration, use an already populated cache and pass `-DFETCHCONTENT_FULLY_DISCONNECTED=ON`. The native tests use the host C compiler and do not download or use the Pico SDK; they cannot share the ARM compiler's build artifacts.

For USB installation and firmware generation with the same tool, build a USB-enabled picotool from an existing source checkout and install it into the shared cache with `PICOTOOL_FLAT_INSTALL=ON` and `CMAKE_INSTALL_PREFIX` set to the cache path. The host runners prefer this shared executable when it supports USB, otherwise they retain the `build/picotool-usb/picotool` fallback. `--picotool` and `PICOTOOL` override either choice. A custom CMake-only cache path must also be passed through `PICOTOOL_FETCH_FROM_GIT_PATH` or `--picotool` for the host runners.

```sh
git -C /path/to/pico-sdk submodule update --init lib/tinyusb
cmake -S . -B build -G Ninja -DPICO_SDK_PATH=/path/to/pico-sdk
cmake --build build
```

For the connected Blue Pill Profile A, configure with `-DPROBE_PROFILE=blackpill-bluepill-profile-a` instead. The profile denies unreviewed internal peripheral diagnostics and exposes explicitly authorized Master SWD. Select `blackpill-standalone` only when no target harness is attached. See [architecture and electrical limits](docs/architecture.md).

Profile A specifies a shared probe-to-target 3.3 V rail and common ground. The target stays powered while the probe has USB power, including BOOTSEL and probe resets. There is no voltage monitor, external isolation, software-controlled target power or independent target power cycle. GP22 is wired to NRST, but reset control is not implemented and must never be treated as power cycling. Verify the shared rail, regulator capacity and backfeeding constraints before use.

The current Profile A harness is reported to have one 470-ohm series resistor on each of its 21 signal connections, with direct 3.3 V and ground. Series resistance does not provide isolation or fix RP2350 A2 leakage. See the [post-change physical evidence](docs/characterization.md#470-ohm-series-harness) before attempting target writes or driven tests.

The Black Pill profile uses the RP2350A Arm build with a conservative 2 MiB flash configuration. Confirm the flash part and board startup wiring before flashing. GPIO23/24/25 are reserved, but all three controls are disabled by default until the active levels are known. Once confirmed, set `PROBE_BUTTON_ACTIVE`, `PROBE_LED1_ACTIVE`, and `PROBE_LED2_ACTIVE` to `0` (active-low) or `1` (active-high) at CMake configure time. `-1` disables each control independently. The button uses the pull opposite its configured active level; verify that this is appropriate for the board.

Disconnect all target wiring. Identify the probe board physically, enter its ROM BOOTSEL mode using its documented procedure, and install `build/cortex_probe.uf2` on that board's newly enumerated ROM drive. Do not assume GPIO23 is a BOOTSEL button. Do not overwrite another board or an existing firmware installation without authorization and any needed backup. The default USB ID `1209:0001` is the [pid.codes development test pair](https://pid.codes/1209/0001/), not a Cortex-probe production assignment. Override `PROBE_USB_VID` and `PROBE_USB_PID` with an authorized assigned pair before distributing hardware or firmware.

Once a build with the `romBootsel` capability is installed, subsequent updates can enter ROM over Master without pressing a button:

```sh
node host/cli/cortex-probe.js bootsel --yes --serial YOUR_PROBE_SERIAL
picotool load -v build/cortex_probe.uf2 --ser YOUR_PROBE_SERIAL
picotool reboot --ser YOUR_PROBE_SERIAL
```

Use a USB-enabled `picotool`, or install the UF2 on the matching ROM drive. The Master command releases leases, stops Tunnel loopback, and disconnects the application USB functions. It does not write flash or touch the target. Linux verifies that ROM BOOTSEL enumerates with the same serial; on other systems the CLI requires `--port` and can only report the Master acknowledgement. Keep the physical BOOTSEL procedure as a recovery path for older or nonbooting firmware.

### ROM-first installer

On Linux, after physically identifying the board and confirming its flash size from reliable hardware information, use:

```sh
node host/cli/install.js --serial YOUR_PROBE_SERIAL --profile blackpill-bluepill-profile-a \
	--flash-bytes VERIFIED_FLASH_SIZE_IN_BYTES --confirm-write \
	--sdk-path /path/to/pico-sdk --picotool /path/to/usb-enabled/picotool
```

The installer recognizes the selected serial in ROM or application mode and refuses disconnected, incomplete, unresponsive or ambiguous identities. Before writing it identifies the RP2350 A2/QFN60, builds and tests the requested profile, validates UF2 addresses, and saves and verifies the entire operator-specified flash range. It fills portions of touched 4 KiB sectors outside the firmware from that backup and loads the resulting UF2 with verification, skipping unchanged sectors and without requesting a full-chip erase. The backup is retained as evidence, not automatically restored. After reboot it checks the build identity, passive GPIO register state, both CDC interfaces, Tunnel software loopback, and DAP identification and connection refusal. It records a report and promotes a last-known-good image only after these checks. A failed installation retains the backup and report under `build/validation`.

For subsequent development updates where a full preflash backup has already been retained, pass `--fast-iteration`. It saves and verifies only the erase-sector span occupied by the new image, still preserves untouched bytes in those sectors, and still verifies the written image. Its report explicitly records the smaller backup scope; it is not a full-flash backup.

With a confirmed Profile A SWD connection and a locally built observer image, the STM32 observer can be programmed using the existing Wicro checkout:

```sh
node host/cli/flash-observer.js --serial YOUR_PROBE_SERIAL --wicro-root /path/to/wicro --confirm-write
```

This command halts the target, erases occupied 1 KiB flash pages, writes and verifies the image, then requests a target software reset. It does not back up STM32 flash, modify option bytes or perform mass erase. SWD communication can fail; an interrupted write is not blindly repeated and the command attempts to lock the flash controller. Successful programming does not validate the data-pin wiring.

**Hard-wired target:** The legacy backup is electrically unsafe and must never be restored or booted with this target attached. Do not reboot or power-cycle into an unknown or legacy image. If installation fails, keep or return the probe to ROM BOOTSEL without booting the existing flash and investigate; install only the connected-profile Cortex-probe firmware after its prerequisites are met. Software cannot guarantee electrical safety in ROM or before application startup.

The flash size is an operator assertion, not a hardware measurement. `picotool` guesses its size from flash contents and often cannot determine it on an erased device; any available conflicting guess stops installation. Verify the flash part and size independently before using this command. The installer cannot establish wiring, voltage, isolation, power sequencing, or ROM/reset pin behavior. For an unwired board, `blackpill-standalone` additionally requires `--confirm-no-target`.

## Automated development

On Linux, install the host dependencies with `npm --prefix host ci` and start with a BOOTSEL-capable Cortex-probe application and no external wiring. Close other probe sessions. Use a USB-enabled `picotool` with permission to access the matching ROM device, and a cached SDK path or `--sdk-path /path/to/pico-sdk`.

```sh
npm --prefix host run develop -- --confirm-no-target --serial YOUR_PROBE_SERIAL --picotool /path/to/picotool --seconds 30
```

The command builds, runs native and host tests, selects the serial in application and ROM modes, saves and verifies a pre-flash UF2, flashes with readback verification, and checks the running build ID. It then runs internal diagnostics, timing, capture, and concurrent USB checks. Reports, flashed UF2s, and pre-flash images live under `build/validation/<buildId>/`; only a hardware-validated image replaces `build/recovery/<serial>/last-known-good.uf2`. Benchmarks compare with the latest passing run for the same serial, workload version, duration, host CPU and runtime, benchmark source and lockfile hashes, USB IDs, probe build settings, board profile and measured clock configuration, even after runs with different settings. The report names the baseline build and flags drops over 10% separately from functional failures. The SDK path is included, but changes within that path are not fingerprinted; review SDK and compiler changes before interpreting comparisons. Change the workload version when the concurrent benchmark changes. Do not run overlapping deployments from the same workspace.

There is no automatic rollback. The following manual recovery is for a **disconnected, target-free board only**. Never restore the legacy backup on the hard-wired target setup. For an unwired board, enter ROM with the Master command above or use the board's physical BOOTSEL procedure if Master is unavailable. Verify the ROM serial before writing:

```sh
picotool load -v build/recovery/YOUR_PROBE_SERIAL/last-known-good.uf2 --ser YOUR_PROBE_SERIAL --vid 0x2e8a --pid 0x000f
picotool reboot --ser YOUR_PROBE_SERIAL --vid 0x2e8a --pid 0x000f
```

## Host toolkit

Use Node.js 20+. On Linux, discovery matches the USB product, VID/PID, serial and interface number, not `/dev/ttyACM*` order. Use `--vid` and `--pid` for a configured alternate pair, `--serial` to select one board, or `--port` for an explicit Master path. On other platforms use explicit paths; automatic discovery is not implemented there.

```sh
npm --prefix host ci
node host/cli/cortex-probe.js list
node host/cli/cortex-probe.js info
node host/cli/cortex-probe.js capabilities
node host/cli/cortex-probe.js tunnel loopback
node host/cli/cortex-probe.js capture self-test
node host/cli/cortex-probe.js capture packed-self-test
node host/cli/cortex-probe.js capture --vcd probe-capture.vcd
npm --prefix host run bench -- --seconds 30
```

The live bench command requires Linux access to both TTYs and the USB device node. It checks all three interfaces concurrently, keeps external drivers disabled, and reports verified payload bytes and round-trip latency. It briefly latches and recovers STOP; do not run it during another probe session. The newer diagnostic build also provides `hardware-self-test` and `report` (`--human` for a summary).

VCD export writes a new file and starts at the first stored sample, with timestamps derived from the programmed sample period. It does not record a calibrated trigger timestamp. `capture self-test --vcd PATH` exports a synthetic countdown, not GPIO observations. The automated development command retains that file as `internal-capture.vcd` alongside its report.

Set `PROBE_CAPTURE_WORDS` at CMake configure time to allocate 4,096 to 32,768 32-bit words for finite capture (default 4,096, or 16 KiB). The host SDK exposes packed 1/2/4/8/16-channel capture via `capture.start({ width, hz, count })`, `capture.limits()`, and chunked `capture.readPacked()`.

Applications can import `CortexProbe` from [host/src/index.js](host/src/index.js) or install the local package. Use `safety.observe()` before passive GPIO reservations or software loopback, `safety.keepalive()` to extend that lease, and `close()` in `finally`. A short CLI invocation cannot leave a lease active after closing the Master port.

## Debug with OpenOCD and GDB

With connected Profile A firmware and the verified STM32F103 wiring, run:

```sh
openocd -f host/openocd/cortex-probe.cfg -c 'adapter serial PROBE_SERIAL' \
	-f target/stm32f1x.cfg -c 'reset_config none' -c 'adapter speed 250'
gdb-multiarch path/to/target.elf -ex 'target extended-remote localhost:3333'
```

Use the ELF for the firmware running on the target. For STM32F103, `monitor reset halt` uses a software reset; Cortex-probe does not drive NRST. To leave the target running, use `monitor resume` before `detach`, then stop OpenOCD to release SWD. Close any Master SWD session before connecting OpenOCD. Standalone firmware exposes identification only. JTAG and SWO are not supported.

## Browser use

Build the standalone Cortex-probe page and browser SDK with Node.js 20+:

```sh
npm --prefix host ci
npm --prefix host run build:browser
python3 -m http.server 8766 --bind 127.0.0.1 --directory host/dist
```

Open `http://127.0.0.1:8766/` in a browser with Web Serial support, such as desktop Chrome or Edge. Choose the **Master** serial interface, not **Tunnel**, in the port picker. The page shows probe information, capabilities, and diagnostics. Deploy the build to HTTPS for remote use. No Node.js server or emulator is required at runtime; Linux serial device permissions still apply.

On Linux, Chromium's picker can show **Cortex-probe Master** and **Cortex-probe Tunnel** instead of the shared USB product name. Install the optional [udev rule](host/udev/99-cortex-probe-vcp.rules):

```sh
sudo install -m 0644 host/udev/99-cortex-probe-vcp.rules /etc/udev/rules.d/
sudo udevadm control --reload-rules
```

Close any open serial sessions, unplug and reconnect the probe, then reopen the port picker. The rule also creates `/dev/cortex-probe/<serial>-master` and `/dev/cortex-probe/<serial>-tunnel` without changing permissions. Without the rule, Linux's `/dev/serial/by-id/` links end in `-if00` for Master and `-if02` for Tunnel; do not rely on `ttyACM` numbering. The firmware already names the USB interfaces separately, but browser and OS pickers decide whether to use those names. This rule only affects Linux.

To integrate with another frontend, copy the generated `cortex-probe.js` to its static assets. Call `connect()` from a user action so the browser can open the port picker:

```js
import { CortexProbe } from './cortex-probe.js';

connectButton.onclick = async () => {
	const probe = await CortexProbe.connect();
	try {
		console.log(await probe.system.info());
	} finally {
		await probe.close();
	}
};
```

The module also exports `ReplayBackend` and target metadata helpers for offline use. The browser build does not provide the Node-only firmware installer or native USB tooling.

## Tests and status

After cloning, initialize the pinned [Cortex-emu](https://github.com/Jozo132/cortex-emu) dependency. The native tests build it from source on Linux or on Windows with Visual Studio C tools; the RP2350 firmware does not link it.

```sh
git submodule update --init --recursive
cmake -S tests -B build-tests
cmake --build build-tests --config Debug
ctest --test-dir build-tests -C Debug --output-on-failure
npm --prefix host ci
npm --prefix host test
npm --prefix host run test:emu
```

`test:emu` runs the upstream emulator checks under Node.js with LLVM (`clang++` or `clang`, and `wasm-ld`). The Cortex-probe browser build does not require LLVM or WebAssembly.

For the locally preserved capture lockup archive, verify its firmware, map, build cache, and SDK records before testing ELF/UF2 import:

```sh
cmake -S tests -B build-tests -DPROBE_STREAM_ARCHIVE=/absolute/path/to/stream-lockup-128b8bd9ebc37234b083d41e
cmake --build build-tests --target cortex_emu_test --config Debug
ctest --test-dir build-tests -C Debug -R '^probe_stream_archive_import$' --output-on-failure
```

The archive is not committed. This test checks flash ingestion, not RP2350 execution, and does not authorize deployment.

See the [protocol specification](docs/protocol.md), [architecture and electrical limits](docs/architecture.md), [physical characterization](docs/characterization.md), and [roadmap and bench checklist](docs/roadmap.md). Cross-building and host tests do not establish physical validation. Software safety policies do not replace electrical isolation.