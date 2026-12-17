# ESP-01 programming fixture

The [pinout](pinout.json) records the RP2350 GPIO wiring and line policy.
Runtime pad IDs are distinct logical identifiers for the probe protocol.
They do not specify physical connector positions. The fixture uses 3.3 V
logic and common ground.

Apply the runtime pinout with `probe.system.setPinout(runtimePinout)`
followed by `probe.system.setPinoutRoutes(runtimeRoutes)`. Read both
back before arming capture. The volatile route has zero output grants.
The boot UART is observed on GP11 with a falling-edge trigger.

The current receiver-policy protocol requires SWD reads of target
identity, input and protection registers. The ESP-01 connection has no
SWD transport, so its wire-level receiver policy is empty. The reset
line policy requires a dedicated bounded operation that owns GP15,
asserts low, then releases the line to high impedance. Arm a falling-edge capture on GP11, then call `probe.gpio.resetEsp01()`.
The runtime fixture name and reset pad must match, SWD must be idle, and
GP15 must already be a high input with pulls disabled. The probe drives
only low for 1 ms. GP11 remains input-only throughout.

## USB serial tunnel

Keep the Master connection open in observe mode with the ESP-01 pinout
installed. Open the second VCP with DTR asserted and 8N1 line coding.
Use 74880 baud for ROM boot output. The bridge takes the baud rate from
the VCP and claims UART1, GP10 and GP11 for the session. Closing the
VCP releases both pins. Use the Master connection for the reset command.
The UART bridge and the GP11 logic capture use the same receive pin,
so run them separately.
