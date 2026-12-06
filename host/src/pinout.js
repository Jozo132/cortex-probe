import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PinoutError, normalizePinout, resolvePinout } from './pinout-resolver.js';
import { validateTargetDescriptor } from './targets.js';

export { PinoutError, normalizePinout, resolvePinout };

export const defaultCatalogue = fileURLToPath(new URL('../../tools/mcu_data_generated/data/', import.meta.url));

async function readCatalogueJson(path) {
    try {
        return JSON.parse(await readFile(path, 'utf8'));
    } catch (error) {
        if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
        throw new PinoutError('missing-data', `Missing catalogue file: ${path}`);
    }
}

export async function resolveTargetPinout(target, { catalogue = defaultCatalogue, signals, configuration, maxSolutions, maxSearchNodes } = {}) {
    const { id, silicon, pinout } = validateTargetDescriptor(target);
    if (!pinout || !silicon.package) throw new PinoutError('missing-data', `No pinout metadata for ${id}`);
    if (typeof pinout.vendor !== 'string' || !/^[a-z0-9]+$/.test(pinout.vendor)) {
        throw new PinoutError('missing-data', `Missing or invalid catalogue vendor for ${id}`);
    }
    if (typeof pinout.die !== 'string' || !/^[a-z0-9]+$/.test(pinout.die)) {
        throw new PinoutError('missing-data', `Missing or invalid catalogue die for ${id}`);
    }
    const index = await readCatalogueJson(resolve(catalogue, pinout.vendor, 'index.json'));
    const entry = index.devices?.[pinout.die];
    if (!entry) throw new PinoutError('missing-data', `Catalogue has no entry for ${pinout.die}`);
    const file = `mcu/${pinout.die}.json`;
    if (entry.file !== file) throw new PinoutError('unsupported-data', `Unsupported device path for ${pinout.die}: ${entry.file}`);
    const document = await readCatalogueJson(resolve(catalogue, pinout.vendor, file));
    if (document.name !== pinout.die) throw new PinoutError('missing-data', `Unexpected die in ${file}`);
    return { targetId: id, source: { vendor: pinout.vendor, die: pinout.die, file: `${pinout.vendor}/${file}` },
        ...resolvePinout(document, { device: silicon.device, packageName: silicon.package, signals, configuration, maxSolutions, maxSearchNodes }) };
}

export async function resolveTimerFixture(target, fixture, { catalogue, maxSolutions, maxSearchNodes } = {}) {
    if (fixture.target !== target.silicon?.device || !fixture.timer?.configuration) {
        throw new PinoutError('fixture-mismatch', 'Fixture requires matching target and timer configuration metadata');
    }
    const signals = fixture.lines.map((line) => `${fixture.timer.peripheral}_${line.timer}`);
    const result = await resolveTargetPinout(target, { catalogue, signals, configuration: fixture.timer.configuration, maxSolutions, maxSearchNodes });
    const solution = result.solutions.find(({ routes }) => routes.every((route, index) =>
        route.pad === fixture.lines[index].target && route.position === String(fixture.lines[index].packagePin)));
    if (!solution && result.truncated) throw new PinoutError('search-limit', 'Fixture match was not found before the solution limit');
    if (!solution) throw new PinoutError('fixture-mismatch', 'Fixture pads or package pins disagree with the catalogue');
    const { solutions, ...identity } = result;
    return { ...identity, profile: fixture.profile, configuration: solution.configuration,
        lines: solution.routes.map((route, index) => ({ ...route, fixtureSignal: fixture.lines[index].signal,
            probe: fixture.lines[index].probe })) };
}