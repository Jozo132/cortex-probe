import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { CortexProbe } from "../src/index.js";

export async function exerciseMotionPreset(probe, fixture) {
    let handle;
    const results = [];
    try {
        await fixture.prepare(probe);
        const common = { initialAB: 0, setupTicks: 3, holdTicks: 3, responseTicks: 4, spacingTicks: 2 };
        for (const bindings of fixture.bindings) {
            const config = { ...common, bindings };
            const route = handle === undefined ? await probe.motion.create(config) : await probe.motion.rebind(handle, config);
            handle = route.handle;
            await fixture.select(bindings);
            await probe.motion.arm(handle, 2_000_000);
            const initial = await fixture.position();
            await fixture.burst(12, route.tickUs);
            assert.equal(await fixture.position() - initial, 48);
            await fixture.burst(-5, route.tickUs);
            assert.equal(await fixture.position() - initial, 28);
            const result = await probe.motion.read(handle);
            assert.equal(result.state, "running");
            assert.equal(result.steps, 17);
            assert.equal(result.position, 7);
            assert.equal(result.setupViolations + result.holdViolations + result.overruns, 0);
            await probe.motion.stop(handle);
            results.push(result);
        }
        return results;
    } finally {
        try {
            if (handle !== undefined) await probe.motion.unlink(handle);
        } finally {
            try { await probe.safety.release(); }
            finally { await fixture.release(); }
        }
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const [approval, serial, fixturePath] = process.argv.slice(2);
    if (approval !== "--authorized-bench" || !serial || !fixturePath) {
        console.error("Usage: node host/tools/motion-preset-example.mjs --authorized-bench SERIAL FIXTURE_MODULE");
        process.exitCode = 2;
    } else {
        const { default: fixture } = await import(pathToFileURL(fixturePath).href);
        assert.equal(fixture.bindings.length, 2);
        const probe = await CortexProbe.connect({ serial });
        try { console.log(JSON.stringify(await exerciseMotionPreset(probe, fixture), null, 2)); }
        finally { await probe.close(); }
    }
}