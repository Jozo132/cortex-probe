import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { defaultCatalogue, normalizePinout, resolvePinout } from '../src/pinout.js';

const root = resolve(process.argv[2] ?? defaultCatalogue);
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const index = read(resolve(root, 'index.json'));
const report = { families: {}, limitations: [], total: { devices: 0, packages: 0, queried: 0, errors: 0 } };
const ipCache = new Map();
for (const [vendor, vendorInfo] of Object.entries(index.vendors)) {
    const catalogue = read(resolve(root, vendorInfo.index));
    for (const [name, entry] of Object.entries(catalogue.devices)) {
        const family = report.families[entry.family] ??= { vendor, devices: 0, packages: 0, queried: 0,
            errors: {}, unresolvedFields: {}, modes: { af: 0, analog: 0, requires: 0, sharedPositions: 0 } };
        const document = read(resolve(root, vendor, entry.file));
        family.devices++;
        report.total.devices++;
        const peripherals = new Map((document.peripherals ?? []).map(peripheral => [peripheral.name, peripheral]));
        const fields = new Set();
        for (const gpio of document.gpios ?? []) for (const route of gpio.functions ?? []) {
            if (route.af !== undefined) family.modes.af++;
            if (route.analog) family.modes.analog++;
            if (route.requires) {
                family.modes.requires++;
                for (const field of Object.keys(route.requires)) fields.add(field);
            }
        }
        for (const field of fields) {
            const [instance, register, fieldName, ...extra] = field.split('.');
            const peripheral = peripherals.get(instance);
            let reason;
            if (extra.length || !register || !fieldName || !peripheral) reason = 'unknown instance or field path';
            else if (!peripheral.kind || !peripheral.version) reason = 'missing IP identity';
            else {
                const path = resolve(root, vendor, 'ip', peripheral.kind, `${peripheral.version}.json`);
                if (!ipCache.has(path)) {
                    try {
                        const ip = read(path);
                        ipCache.set(path, new Set(Object.values(ip.blocks ?? {}).flatMap(block =>
                            (block.registers ?? []).flatMap(reg => (reg.fields ?? []).map(item => `${reg.name}.${item.name}`)))));
                    } catch (error) {
                        if (error.code !== 'ENOENT') throw error;
                        ipCache.set(path, null);
                    }
                }
                const known = ipCache.get(path);
                if (!known) reason = 'missing IP file';
                else if (!known.has(`${register}.${fieldName}`)) reason = 'field absent from representative IP';
            }
            if (reason) {
                const record = family.unresolvedFields[reason] ??= { count: 0, examples: [] };
                record.count++;
                if (record.examples.length < 3) record.examples.push(`${name}:${field}`);
            }
        }
        for (const pkg of document.packages ?? []) {
            family.packages++;
            report.total.packages++;
            family.modes.sharedPositions += (pkg.pins ?? []).filter(pin => pin.names?.length > 1).length;
            try {
                const request = { device: pkg.variant.replace(/[xX]/g, '6'), packageName: pkg.name };
                const normalized = normalizePinout(document, request);
                if (!normalized.routes.length) throw Object.assign(new Error('No bonded routes'), { code: 'missing-route' });
                resolvePinout(document, { ...request, signals: [normalized.routes[0].signal], maxSolutions: 1 });
                family.queried++;
                report.total.queried++;
            } catch (error) {
                const key = `${error.code ?? error.name}: ${error.message}`;
                const record = family.errors[key] ??= { count: 0, examples: [] };
                record.count++;
                report.total.errors++;
                if (record.examples.length < 3) record.examples.push(`${name}:${pkg.name}:${pkg.variant}`);
            }
        }
    }
}
report.limitations.push('One bonded signal per package is queried; this is not exhaustive combination or silicon validation.');
report.limitations.push('IP field checks search representative blocks and do not prove the register applies to each device.');
report.limitations.push('Unencoded operating modes, switch controls and electrical restrictions remain unknown.');
console.log(JSON.stringify(report, null, 2));
const unexpected = Object.entries(report.families).flatMap(([family, details]) => Object.entries(details.errors)
    .filter(([error]) => family !== 'rp2040' || error !== 'unsupported-data: Invalid routing data for GPIO26'));
if (unexpected.length) process.exitCode = 1;