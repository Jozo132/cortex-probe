export { captureModuleInputs } from "./module-signals.js";
export { planModuleIO, findModuleRoutes } from "./modules.js";
export { liveExperiment } from "./module-live.js";
export { closedLoop } from "./module-loop.js";
export { createReplayModel, replayModule } from "./module-emu.js";
export { JtagTransport } from "./jtag.js";
export { openDebugTarget } from "./debug/target.js";
export { N76e003Debug, N76e003Icp, openN76e003Ocd } from "./debug/n76e003.js";
export { startGdbServer } from "./debug/rsp.js";
// @ts-check

import { CortexProbe as Probe } from "./probe.js";
import { listProbes, openSerial } from "./serial.js";

export { ProbeError, stepDirQuadrature } from "./probe.js";
export { listProbes } from "./serial.js";
export { planMatrix, executeMatrix, assessMatrixResults, summarizeMatrixTimings } from "./matrix-suite.js";

export class CortexProbe extends Probe {
    /** @param {{path?: string, serial?: string, transport?: import('./probe.js').Transport, vid?: string, pid?: string}} [options] */
    static async connect(options = {}) {
        if (options.transport) return this.connectTransport(options.transport);
        let path = options.path;
        if (!path) {
            const devices = (await listProbes(options)).filter(device => device.master &&
                (!options.serial || options.serial.toLowerCase() === device.serial.toLowerCase()));
            if (devices.length !== 1) throw new Error("Expected one Master port; use --serial or --port");
            path = devices[0].master;
        }
        return this.connectTransport(await openSerial(path));
    }
}
