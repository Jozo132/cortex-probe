export class PinoutError extends Error {
    constructor(code, message) {
        super(message);
        this.name = 'PinoutError';
        this.code = code;
    }
}

export function resolvePinout(document, { device, packageName, signals, configuration = {} }) {
    if (!document) throw new PinoutError('missing-data', 'Missing MCU document');
    if (document.family !== 'stm32f1' || document.schema !== 2) {
        throw new PinoutError('unsupported-data', `Unsupported catalogue family/schema: ${document.family}/${document.schema}`);
    }
    if (!Array.isArray(document.packages) || !Array.isArray(document.gpios)) {
        throw new PinoutError('missing-data', 'Missing package or GPIO catalogue data');
    }
    if (typeof device !== 'string' || typeof packageName !== 'string' || !Array.isArray(signals) || !signals.length ||
        signals.some((signal) => typeof signal !== 'string' || !signal) || new Set(signals).size !== signals.length ||
        !configuration || typeof configuration !== 'object' || Array.isArray(configuration) ||
        Object.values(configuration).some((value) => !Number.isSafeInteger(value) || value < 0)) {
        throw new TypeError('Expected a device, package, distinct signal names and integer register field values');
    }
    const matches = document.packages.filter((entry) => entry.name === packageName &&
        typeof entry.variant === 'string' && entry.variant.length === device.length &&
        [...entry.variant].every((character, index) => character === 'x' || character.toUpperCase() === device[index].toUpperCase()));
    if (matches.length !== 1 || !Array.isArray(matches[0].pins)) {
        throw new PinoutError('missing-data', `No unambiguous pin list for ${device} ${packageName}`);
    }
    const [bondout] = matches;
    const routes = new Map(signals.map((signal) => [signal, []]));
    const pads = new Map(document.gpios.map((gpio) => [gpio.name, gpio.functions ?? []]));
    for (const { position, names } of bondout.pins) {
        for (const pad of new Set(names)) {
            for (const { signal, requires = {}, af, analog } of pads.get(pad) ?? []) {
                routes.get(signal)?.push({ signal, pad, position, requires, ...(af === undefined ? {} : { af }),
                    ...(analog === undefined ? {} : { analog }) });
            }
        }
    }
    const missing = signals.filter((signal) => !routes.get(signal).length);
    if (missing.length) throw new PinoutError('missing-route', `No bonded route in catalogue for ${missing.join(', ')}`);

    const solutions = [];
    const selected = [];
    const occupied = new Set();
    const selectedPads = new Set();
    function visit(index, fields) {
        if (index === signals.length) {
            solutions.push({ configuration: fields, routes: structuredClone(selected) });
            return;
        }
        for (const route of routes.get(signals[index])) {
            if (occupied.has(route.position) || selectedPads.has(route.pad) ||
                Object.entries(route.requires).some(([field, value]) => Object.hasOwn(fields, field) && fields[field] !== value)) continue;
            occupied.add(route.position);
            selectedPads.add(route.pad);
            selected.push(route);
            visit(index + 1, { ...fields, ...route.requires });
            selected.pop();
            selectedPads.delete(route.pad);
            occupied.delete(route.position);
        }
    }
    visit(0, { ...configuration });
    if (!solutions.length) throw new PinoutError('incompatible', 'No compatible routing for the complete signal set');
    return { device, family: document.family, package: packageName, variant: bondout.variant, solutions };
}