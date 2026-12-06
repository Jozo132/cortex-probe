import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { resolveTargetPinout, resolveTimerFixture } from '../src/pinout.js';

try {
    const { values } = parseArgs({ options: {
        target: { type: 'string' }, fixture: { type: 'string' }, catalogue: { type: 'string' },
        signal: { type: 'string', multiple: true }, configuration: { type: 'string' },
    } });
    if (!values.target || (values.fixture ? values.signal || values.configuration : !values.signal)) {
        throw new Error('Usage: pinout.mjs --target FILE [--catalogue DIR] (--fixture FILE | --signal NAME ... [--configuration JSON])');
    }
    const target = JSON.parse(await readFile(values.target, 'utf8'));
    const result = values.fixture ? await resolveTimerFixture(target, JSON.parse(await readFile(values.fixture, 'utf8')), values) :
        await resolveTargetPinout(target, { catalogue: values.catalogue, signals: values.signal,
            configuration: values.configuration === undefined ? undefined : JSON.parse(values.configuration) });
    console.log(JSON.stringify(result, null, 2));
} catch (error) {
    console.error(`${error.code ? `${error.code}: ` : ''}${error.message}`);
    process.exitCode = 1;
}