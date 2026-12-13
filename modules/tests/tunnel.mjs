import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { CortexProbe, listProbes } from "../../host/src/index.js";
import { openSerial } from "../../host/src/serial.js";
import { buildModule } from "../../host/tools/build-module.mjs";

const serial = process.argv[2];
const device = (await listProbes()).find(d => d.serial === serial);
assert(device?.master && device.tunnel);
const probe = await CortexProbe.connect({serial});
const dir = mkdtempSync(resolve(tmpdir(), "board-"));
let tunnel, run;
try {
    await probe.safety.observe(5000);
    const {loadAddress} = await probe.modules.capabilities();
    const image = resolve(dir, "controller.module");
    buildModule(resolve(import.meta.dirname, "../examples/controller.json"), image, loadAddress);
    const controller = await probe.modules.install(readFileSync(image));
    const parameters = {override:0};
    const fault = await controller.start({parameters,periodUs:1000001});
    await delay(50);
    const failed = await fault.stopAndVerifyRelease();
    assert.equal(failed.state, "failed");
    assert.equal(failed.error, "module");
    run = await controller.start({parameters,periodUs:5000,renewMs:500});
    tunnel = await openSerial(device.tunnel);
    let response = "";
    tunnel.onData(bytes => response += bytes.toString());
    async function exchange(request, expected) {
        await tunnel.write(Buffer.from(request));
        for (let i = 0; i < 100 && response.length < expected.length; ++i) await delay(10);
        assert.equal(response, expected);
        console.log(response.trim());
        response = "";
    }
    await delay(50);
    await tunnel.write(Buffer.from("G21 G90 G1 X"));
    await delay(30);
    await exchange("1 F600\nG91 Y1\n?", "ok\r\nok\r\n<Run|MPos:0.000,0.000,0.000>\r\n");
    await run.patch({values:{override:100}});
    await delay(400);
    await exchange("?", "<Idle|MPos:1.000,1.000,0.000>\r\n");
    assert.deepEqual(await run.snapshot(), {x_um:1000,queued:0});
    await exchange("!G0 X2\n?", "ok\r\n<Hold|MPos:1.000,1.000,0.000>\r\n");
    await exchange("~\x18G99\n$H\n?", "reset\r\nerror:1\r\nok\r\n<Idle|MPos:0.000,0.000,0.000>\r\n");
    assert.equal((await run.metrics()).revision, 1);
} finally {
    try {
        await tunnel?.close();
        if (run) console.log(await run.stopAndVerifyRelease());
        await probe.modules.remove();
    } finally {
        await probe.close();
        rmSync(dir, {recursive:true, force:true});
    }
}
