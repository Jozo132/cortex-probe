export { captureModuleInputs } from "./module-signals.js";
export { createReplayModel, replayModule } from "./module-emu.js";
export { liveExperiment } from "./module-live.js";
import { CortexProbe as Probe } from "./probe.js";

export { ProbeError, stepDirQuadrature } from "./probe.js";
export { ReplayBackend } from "./replay.js";
export { parseMacroV3 } from "./macro-v3.js";
export { planModuleIO, findModuleRoutes } from "./modules.js";
export * from "./targets.js";

export class CortexProbe extends Probe {
    static async connect({ port, transport, serial = globalThis.navigator?.serial } = {}) {
        if (transport) return this.connectTransport(transport);
        if (!port) {
            if (!serial) throw new Error("Web Serial requires a supported browser and a secure context");
            port = await serial.requestPort({ filters: [{ usbVendorId: 0x1209, usbProductId: 0x0001 }] });
        }
        await port.open({ baudRate: 115200 });
        try {
            await port.setSignals({ dataTerminalReady: true });
        } catch (error) {
            await port.close().catch(() => {});
            throw error;
        }
        return this.connectTransport(await openTransport(port));
    }
}

async function openTransport(port) {
    let reader;
    let writer;
    try {
        reader = port.readable?.getReader();
        writer = port.writable?.getWriter();
        if (!reader || !writer) throw new Error("Probe serial streams are unavailable");
    } catch (error) {
        reader?.releaseLock();
        writer?.releaseLock();
        await port.close().catch(() => {});
        throw error;
    }

    let receive;
    let closing;
    const reading = (async () => {
        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done) return new Error("Probe disconnected");
                receive?.(value);
            }
        } catch (error) {
            return error;
        }
    })();

    function close() {
        closing ??= Promise.resolve().then(async () => {
            await Promise.allSettled([reader.cancel(), writer.abort()]);
            await reading;
            reader.releaseLock();
            writer.releaseLock();
            await port.close();
        });
        return closing;
    }

    return {
        write: data => writer.write(data),
        onData: callback => { receive = callback; },
        onDisconnect: callback => {
            void reading.then(error => {
                if (closing) return;
                void close().catch(() => {});
                callback(error);
            });
        },
        close
    };
}