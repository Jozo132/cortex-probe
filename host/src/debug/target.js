import { Ch32v003Debug } from "./ch32v003.js";
import { Ch32v307Debug } from "./wch-rvswd.js";
import { Stm32f103Debug } from "./stm32f103.js";
import { N76e003Debug, N76e003Icp } from "./n76e003.js";
import { ProbeError } from "../probe.js";

export async function inspectDebugPolicy(probe) {
    const capabilities = await probe.system.capabilities();
    let fixture;
    try { fixture = await probe.system.getFixture(); }
    catch (error) {
        if (!(error instanceof ProbeError) || error.command !== 0x0128 || error.status !== 3 ||
            !capabilities.swd || capabilities.wchSwio || capabilities.wchSwioArdulink) throw error;
        // Firmware predating fixture policies advertises Arm SWD over Master.
        const { swdio, swclk } = await probe.system.getPinoutRoutes();
        fixture = { protocol: "arm", interfaces: ["master"], dataPin: swdio, clockPin: swclk };
    }
    if (!fixture.interfaces.includes("master")) throw new Error("The runtime fixture must enable the Master debugger interface");
    switch (fixture.protocol) {
        case "wch-swio":
            if (capabilities.wchSwio) return { fixture, adapter: Ch32v003Debug };
            break;
        case "wch-rvswd":
            if (capabilities.wchRvswd) return { fixture, adapter: Ch32v307Debug };
            break;
        case "arm":
            if (capabilities.swd) return { fixture, adapter: Stm32f103Debug };
            break;
        case "nuvoton-icp":
            if (capabilities.nuvotonOcd) return { fixture, adapter: N76e003Debug };
            if (capabilities.nuvotonIcp) return { fixture, adapter: N76e003Icp, programmingOnly: true };
            break;
    }
    throw new Error(`No native debugger for the configured ${fixture.protocol} Master interface`);
}

export async function openDebugTarget(probe, { autoSwap = false } = {}) {
    const policy = await inspectDebugPolicy(probe);
    if (autoSwap) {
        const capabilities = await probe.system.capabilities();
        if (capabilities.autoSwap !== true) {
            throw new Error("Probe firmware does not support native RP2350 kernel auto-swap");
        }
        await probe.system.setAutoSwap(true);
    }
    const target = await policy.adapter.open(probe);
    if (autoSwap) {
        const status = await probe.system.getAutoSwap();
        target.pinsSwapped = status.swapped;
    }
    return target;
}
