import { Ch32v003Debug } from "./ch32v003.js";
import { Stm32f103Debug } from "./stm32f103.js";

export async function inspectDebugPolicy(probe) {
    const fixture = await probe.system.getFixture();
    const capabilities = await probe.system.capabilities();
    if (!fixture.interfaces.includes("master")) throw new Error("The runtime fixture must enable the Master debugger interface");
    switch (fixture.protocol) {
        case "wch-swio":
            if (capabilities.wchSwio) return { fixture, adapter: Ch32v003Debug };
            break;
        case "arm":
            if (capabilities.swd) return { fixture, adapter: Stm32f103Debug };
            break;
    }
    throw new Error(`No native debugger for the configured ${fixture.protocol} Master interface`);
}

export async function openDebugTarget(probe) {
    const { adapter } = await inspectDebugPolicy(probe);
    return adapter.open(probe);
}
