# Repository Guidelines

Read and follow this file before editing. For work inside a submodule, also read and follow its own instructions.

For bench work, start with the [hardware testing and calibration runbook](docs/hardware-testing-runbook.md).

## Roadmap and ownership

Ship target transports, debugger interfaces and peripheral backends in the normal RP2350 firmware. Select and constrain them through persisted runtime fixture policy. A fixture or protocol change must take effect without rebuilding or reflashing the probe.

Organize the roadmap around Cortex-M emulation capabilities and reusable probe operations. The STM32F103 is one silicon reference; CNC is one workload for exercising timers, GPIO, interrupts, and timing under load. Neither defines the platform roadmap.

| Layer | Owns |
| --- | --- |
| Cortex-emu core | Instruction semantics, exceptions, interrupts, memory access, and execution timing. Gate behavior by architecture and test it with small, focused sequences. |
| Cortex-emu peripherals and profiles | Reusable state machines such as output compare and encoder counting. Profiles supply register maps, pin routing, clock gates, and device quirks. |
| Cortex-probe firmware and board profiles | Reusable bench operations such as timestamped edge capture, scheduled output, pin ownership, bounded execution, and cleanup. Board profiles define wiring and electrical restrictions. |
| Qualification workloads | G-code, motor models, and stress scenarios exercise the platform from outside its core. Keep application policy out of shared operations and command APIs. |

## Next probe checkpoint

- Scope the next checkpoint to hardware-timestamped digital capture. Use the existing DIR/STEP trace and an unrelated GPIO or timer trace as acceptance cases through the same API. Keep signal names and workload-specific timing limits in the acceptance cases, not the capture API.
- Follow existing probe integration for resource ownership, board restrictions, bounded execution, and release on completion, stop, timeout, or fault. Report capture resolution, measured uncertainty, and overflow behavior. Treat measurements that straddle an acceptance limit as inconclusive.
- Existing CNC runner, plant, and command handlers are qualification code, not precedent for new platform APIs. Reuse them only as needed to exercise capture; do not expand them as part of this checkpoint.

## Coverage and evidence

- Track support by core, device, and capability so a new target has a clear integration path. For each mode, record unit coverage, silicon agreement, and measured timing bounds separately. Mark untested or inconclusive results explicitly.
- Keep the smallest durable regression in the owning repository's existing tests. Track only fixtures those tests use or compact physical evidence that supports a qualification claim. Keep demo runners, application images, one-off replay scripts, raw logs, repeated captures, and build outputs outside Git by default.

## Commits and history

- Use repository-relative paths in commit subjects, bodies, and newly added text. Do not record Linux, macOS, Windows, or UNC workstation checkout paths. URLs and legitimate system tool paths are allowed.
- Commit at major verified checkpoints. Each commit should deliver one independently testable capability or fix. Name it for the capability or defect, not the workload that exposed it. Write a detailed body covering the evidence, design boundary, exact verification commands and results, and remaining limits.
- Before rewriting history, verify both worktrees, the recorded submodule pin, and the upstream boundary. Commit and verify submodule changes first, then update the parent pin in a separate commit. Never rewrite upstream history or push without authorization.
