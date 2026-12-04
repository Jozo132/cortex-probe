import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { CortexProbe, ReplayBackend } from "../dist/cortex-probe.js";
import { Decoder, encode } from "../src/wire.js";

function mockPort({ negotiate = Uint8Array.of(1, 0, 4) } = {}) {
    const decoder = new Decoder();
    const calls = [];
    let incoming;
    const readable = new ReadableStream({ start: controller => { incoming = controller; } });
    const writable = new WritableStream({ write: bytes => decoder.feed(bytes, request => {
        const payload = request.command === 6 ? negotiate : new TextEncoder().encode('{"name":"Cortex-probe"}');
        const frame = encode({ ...request, flags: 1, payload });
        incoming.enqueue(Uint8Array.from(frame.subarray(0, 3)));
        incoming.enqueue(Uint8Array.from(frame.subarray(3)));
    }) });
    return {
        readable, writable, calls,
        open: async options => { calls.push(options); },
        setSignals: async options => { calls.push(options); },
        close: async () => {
            assert.equal(readable.locked || writable.locked, false);
            calls.push("close");
        },
        unplug: () => incoming.error(new Error("Serial unplugged"))
    };
}

test("the standalone module talks to a Web Serial Master port", async () => {
    assert.equal(typeof ReplayBackend, "function");
    const port = mockPort();
    const serial = { requestPort: async options => {
        assert.deepEqual(options, { filters: [{ usbVendorId: 0x1209, usbProductId: 1 }] });
        return port;
    } };
    const probe = await CortexProbe.connect({ serial });
    assert.ok(probe instanceof CortexProbe);
    assert.deepEqual(await probe.system.info(), { name: "Cortex-probe" });
    await Promise.all([probe.close(), probe.close()]);
    assert.deepEqual(port.calls, [{ baudRate: 115200 }, { dataTerminalReady: true }, "close"]);
});

test("the browser client closes ports that fail negotiation", async () => {
    const port = mockPort({ negotiate: Uint8Array.of(2, 0, 4) });
    await assert.rejects(CortexProbe.connect({ port }), /Unsupported Master protocol/);
    assert.equal(port.calls.at(-1), "close");
});

test("unplugging emits a disconnect and closes the port", async () => {
    const port = mockPort();
    const probe = await CortexProbe.connect({ port });
    const event = once(probe, "disconnect");
    port.unplug();
    const [error] = await event;
    assert.match(error.message, /Serial unplugged/);
    await assert.rejects(probe.system.info(), /Probe closed/);
    await probe.close();
    assert.equal(port.calls.filter(call => call === "close").length, 1);
});