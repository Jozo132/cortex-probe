import { Ch32v003Debug } from "./ch32v003.js";
import { Stm32f103Debug } from "./stm32f103.js";
import { N76e003Icp } from "./n76e003.js";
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
        case "arm":
            if (capabilities.swd) return { fixture, adapter: Stm32f103Debug };
            break;
        case "nuvoton-icp":
            if (capabilities.nuvotonIcp) return { fixture, adapter: N76e003Icp, programmingOnly: true };
            break;
    }
    throw new Error(`No native debugger for the configured ${fixture.protocol} Master interface`);
}

export async function openDebugTarget(probe) {
    const { adapter } = await inspectDebugPolicy(probe);
    return adapter.open(probe);
}
