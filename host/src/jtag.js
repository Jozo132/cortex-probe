const transitions = {
    reset: ["idle", "reset"], idle: ["idle", "selectDR"], selectDR: ["captureDR", "selectIR"],
    captureDR: ["shiftDR", "exitDR"], shiftDR: ["shiftDR", "exitDR"], exitDR: ["pauseDR", "updateDR"],
    pauseDR: ["pauseDR", "resumeDR"], resumeDR: ["shiftDR", "updateDR"], updateDR: ["idle", "selectDR"],
    selectIR: ["captureIR", "reset"], captureIR: ["shiftIR", "exitIR"], shiftIR: ["shiftIR", "exitIR"],
    exitIR: ["pauseIR", "updateIR"], pauseIR: ["pauseIR", "resumeIR"], resumeIR: ["shiftIR", "updateIR"],
    updateIR: ["idle", "selectDR"]
};

function path(from, destination) {
    const remaining = [[from, []]], visited = new Set([from]);
    for (const [current, clocks] of remaining) {
        if (current === destination) return clocks;
        for (const [tms, next] of transitions[current].entries()) {
            if (!visited.has(next)) {
                visited.add(next);
                remaining.push([next, [...clocks, tms]]);
            }
        }
    }
    throw new Error("Unknown TAP state");
}

export function decodeJtagIds(capture, tdoFirst) {
    return tdoFirst.map((tap, index) => {
        const observed = capture.readUInt32LE(index * 4);
        return { ...tap, observed, matches: ((observed & Number(tap.idMask)) >>> 0) === Number(tap.idCode) };
    });
}

export class JtagTransport {
    #probe;
    #opened = false;
    #busy = false;
    #state = null;

    constructor(probe) { this.#probe = probe; }
    get state() { return this.#state; }

    async open({ halfPeriodUs, clockHz, signal } = {}) {
        if (halfPeriodUs !== undefined && (!Number.isInteger(halfPeriodUs) || halfPeriodUs < 1 || halfPeriodUs > 50))
            throw new RangeError("JTAG half-period must be 1-50 microseconds");
        if (clockHz !== undefined && (!Number.isInteger(clockHz) || clockHz < 1000 || clockHz > 5000000))
            throw new RangeError("PIO JTAG clock must be 1000-5000000 Hz");
        if (clockHz !== undefined && halfPeriodUs !== undefined) throw new RangeError("Select either JTAG half-period or PIO clock");
        if (this.#opened || this.#busy) throw new Error("JTAG transport is already in use");
        signal?.throwIfAborted();
        this.#busy = true;
        try {
            if (clockHz !== undefined && (await this.#probe.system.capabilities()).jtagPioClock !== true)
                throw new Error("Probe does not support configurable PIO JTAG");
            const options = Buffer.alloc(clockHz === undefined ? 8 : 12);
            options.writeUInt32LE(30000);
            if (clockHz === undefined) options.writeUInt32LE(halfPeriodUs ?? 10, 4);
            else options.writeUInt32LE(clockHz, 8);
            await this.#probe.request(0x0410, options);
            this.#opened = true;
        } finally {
            this.#busy = false;
        }
        return this.reset({ signal });
    }

    async close() {
        if (this.#busy) throw new Error("Wait for the current JTAG operation to finish");
        if (!this.#opened) return;
        this.#busy = true;
        try { await this.#probe.safety.release(); }
        finally { this.#opened = false; this.#busy = false; this.#state = null; }
    }

    async #execute(operation) {
        if (!this.#opened || this.#busy) throw new Error("JTAG requires one exclusive, open operation");
        this.#busy = true;
        try { return await operation(); }
        catch (error) {
            this.#busy = false;
            try { await this.close(); }
            catch (releaseError) { throw new AggregateError([error, releaseError], "JTAG operation and release failed"); }
            throw error;
        } finally { this.#busy = false; }
    }

    async #clock(tms, count, input, capture, signal) {
        signal?.throwIfAborted();
        const descriptor = (count & 63) | (tms ? 64 : 0) | (capture ? 128 : 0);
        const response = await this.#probe.request(0x0411, Buffer.concat([Buffer.of(1, descriptor), input]), { signal });
        if (response.length !== (capture ? Math.ceil(count / 8) : 0)) throw new Error("Invalid JTAG capture length");
        for (let bit = 0; this.#state && bit < count; bit++) this.#state = transitions[this.#state][tms];
        return response;
    }

    reset({ signal, selectJtag = false } = {}) {
        return this.#execute(async () => {
            if (selectJtag) {
                await this.#clock(1, 56, Buffer.alloc(7), false, signal);
                const selector = 0xe73c;
                for (let bit = 0; bit < 16; bit++)
                    await this.#clock((selector >>> bit) & 1, 1, Buffer.of(0), false, signal);
            }
            await this.#clock(1, 6, Buffer.of(0), false, signal);
            this.#state = "reset";
            await this.#clock(0, 1, Buffer.of(0), false, signal);
        });
    }

    async #move(destination, signal) {
        for (const tms of path(this.#state, destination)) await this.#clock(tms, 1, Buffer.of(0), false, signal);
    }

    move(destination, { signal } = {}) {
        if (!Object.hasOwn(transitions, destination)) throw new RangeError("Unknown TAP state");
        return this.#execute(() => this.#move(destination, signal));
    }

    scan(register, input, count, { signal } = {}) {
        if (!["IR", "DR"].includes(register) || !Number.isSafeInteger(count) || count < 1 ||
            !(input instanceof Uint8Array) || input.length !== Math.ceil(count / 8))
            throw new RangeError("Provide IR or DR, a positive bit length, and exactly ceil(bits/8) bytes");
        return this.#execute(async () => {
            await this.#move(`shift${register}`, signal);
            const output = Buffer.alloc(input.length);
            let offset = 0;
            while (offset < count - 1) {
                const length = Math.min(64, count - 1 - offset);
                const captured = await this.#clock(0, length,
                    input.subarray(offset / 8, Math.ceil((offset + length) / 8)), true, signal);
                captured.copy(output, offset / 8);
                offset += length;
            }
            const last = await this.#clock(1, 1, Buffer.of((input[offset >> 3] >>> (offset & 7)) & 1), true, signal);
            output[offset >> 3] |= (last[0] & 1) << (offset & 7);
            await this.#move("idle", signal);
            return output;
        });
    }
}