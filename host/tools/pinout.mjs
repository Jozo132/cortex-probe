import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { resolveTargetPinout, resolveTimerFixture } from '../src/pinout.js';

try {
    const { values } = parseArgs({ options: {
        target: { type: 'string' }, fixture: { type: 'string' }, catalogue: { type: 'string' },
        signal: { type: 'string', multiple: true }, configuration: { type: 'string' },
        'max-solutions': { type: 'string' }, 'max-search-nodes': { type: 'string' },
    } });
    if (!values.target || (values.fixture ? values.signal || values.configuration : !values.signal)) {
        throw new Error('Usage: pinout.mjs --target FILE [--catalogue DIR] [--max-solutions N] [--max-search-nodes N] (--fixture FILE | --signal NAME ... [--configuration JSON])');
    }
    const target = JSON.parse(await readFile(values.target, 'utf8'));
    const limits = { catalogue: values.catalogue,
        maxSolutions: values['max-solutions'] === undefined ? undefined : Number(values['max-solutions']),
        maxSearchNodes: values['max-search-nodes'] === undefined ? undefined : Number(values['max-search-nodes']) };
    const result = values.fixture ? await resolveTimerFixture(target, JSON.parse(await readFile(values.fixture, 'utf8')), limits) :
        await resolveTargetPinout(target, { ...limits, signals: values.signal,
            configuration: values.configuration === undefined ? undefined : JSON.parse(values.configuration),
        });
    console.log(JSON.stringify(result, null, 2));
} catch (error) {
    console.error(`${error.code ? `${error.code}: ` : ''}${error.message}`);
    process.exitCode = 1;
}