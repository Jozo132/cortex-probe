// @ts-check

/** @param {{high: number, low: number}[]} legs @param {number} periodTicks
 * @param {number[][]} frames @param {number} deadTicks @param {number} minDwellTicks */
export function centerSequence(legs, periodTicks, frames, deadTicks, minDwellTicks) {
    const integer = Number.isSafeInteger;
    if (legs.length < 1 || legs.length > 5 || !integer(periodTicks) || periodTicks < 2 ||
        !frames.length || !integer(periodTicks * frames.length) || !integer(deadTicks) || deadTicks < 0 ||
        deadTicks > periodTicks || !integer(minDwellTicks) || minDwellTicks < 1 || minDwellTicks > 0x7fff) {
        throw new RangeError("Invalid center-aligned timing");
    }
    let mask = 0;
    for (const pin of legs.flatMap(({ high, low }) => [high, low])) {
        if (!integer(pin) || pin < 0 || pin > 15 || (mask & (1 << pin))) throw new RangeError("Invalid or repeated bridge pin");
        mask |= 1 << pin;
    }
    if (frames.some(frame => frame.length !== legs.length || frame.some(width => !integer(width) || width < 0 || width > periodTicks))) {
        throw new RangeError("Invalid center-aligned pulse width");
    }
    const end = periodTicks * frames.length;
    const transitions = new Map([[0, { set: 0, clear: 0 }], [end, { set: 0, clear: 0 }]]);
    /** @param {number} tick @param {"set" | "clear"} direction @param {number} pin */
    function change(tick, direction, pin) {
        const event = transitions.get(tick) ?? { set: 0, clear: 0 };
        event[direction] |= 1 << pin;
        transitions.set(tick, event);
    }
    /** @param {number} from @param {number} to @param {number} pin */
    function interval(from, to, pin) {
        const start = from ? from + deadTicks : 0;
        if (start < to) {
            change(start, "set", pin);
            change(to, "clear", pin);
        }
    }
    for (const [leg, { high, low }] of legs.entries()) {
        /** @type {{from: number, to: number}[]} */
        const active = [];
        for (const [index, frame] of frames.entries()) {
            const width = frame[leg];
            if (!width) continue;
            const from = index * periodTicks + Math.floor((periodTicks - width) / 2);
            const previous = active.at(-1);
            if (previous?.to === from) previous.to += width;
            else active.push({ from, to: from + width });
        }
        let cursor = 0;
        for (const { from, to } of active) {
            interval(cursor, from, low);
            interval(from, to, high);
            cursor = to;
        }
        interval(cursor, end, low);
    }
    const ordered = [...transitions].sort(([left], [right]) => left - right);
    const events = [];
    let value = 0;
    for (const [index, [tick, { set, clear }]] of ordered.slice(0, -1).entries()) {
        value = (value & ~clear) | set;
        let duration = ordered[index + 1][0] - tick;
        if (duration < minDwellTicks) throw new RangeError(`Masked dwell at tick ${tick} is ${duration}; minimum is ${minDwellTicks}`);
        while (duration > 0xffff) {
            const dwellTicks = Math.min(0xffff, duration - minDwellTicks);
            events.push({ value, dwellTicks });
            duration -= dwellTicks;
        }
        events.push({ value, dwellTicks: duration });
    }
    return { mask, events };
}