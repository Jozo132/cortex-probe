'use strict';

const assert = require('node:assert/strict');
const {offlineTestLink} = require('../tools/cortex-emu/scripts/unified-matrix.cjs');

const verdicts = {
    observed: 'Observed',
    limited: 'Limited',
    failed: 'Failed',
    blocked: 'Blocked',
    inconclusive: 'Inconclusive',
};

function renderProbeCoverage(archive, matrix, emulatorBase, hasFile) {
    assert.equal(archive.schemaVersion, 1);
    const targets = new Map(matrix.devices.map(device => [device.id, device]));
    for (const target of archive.probeTargets ?? []) {
        assert(target.id && target.name && target.architecture && !targets.has(target.id), 'Invalid probe target');
        targets.set(target.id, target);
    }
    const paths = new Set();
    const fixtures = new Set();
    const operations = Object.entries(archive.operations);
    const byTarget = new Map();
    const details = [];
    const localLink = (path, label) => {
        assert(hasFile(path.split('#')[0]), `Missing probe coverage source: ${path}`);
        return `[${label}](../${path})`;
    };
    const lines = [
        '# Probe qualification report',
        '',
        'Generated from the pinned emulator inventory and [probe evidence records](../evidence/probe-qualification.json).',
        'Each observation applies to its listed target, fixture, interface and build. Suite links document offline coverage.',
        '',
        '## Native debug protocols',
        '',
        'Observed means the recorded operation succeeded. Limited means a subset was observed. Failed records an unsuccessful operation. Blocked means a prerequisite was missing. Inconclusive means the observation could not settle the outcome. Open means evidence has yet to be recorded. N/E means the listed workflow does not expose that operation.',
        'Requested clock rates and host latency belong in functional results. Electrical timing requires an independent capture.',
        '',
        `| Path and target | ${operations.map(([, title]) => title).join(' | ')} |`,
        `| --- |${' --- |'.repeat(operations.length)}`,
    ];
    for (const path of archive.paths) {
        assert(/^[a-z0-9-]+$/.test(path.id) && !paths.has(path.id), `Invalid or duplicate debug path: ${path.id}`);
        paths.add(path.id);
        const offline = path.offline.map(file => localLink(file, file));
        const excluded = new Set(path.notExposed ?? []);
        for (const operation of excluded) assert(Object.hasOwn(archive.operations, operation), `Unknown operation: ${operation}`);
        details.push('', `### ${path.transport} via ${path.interface}`, '',
            `${path.offlineScope} ${offline.join(' · ')}`);
        for (const fixture of path.fixtures) {
            const target = targets.get(fixture.target);
            assert(target, `Unknown probe target: ${fixture.target}`);
            assert(/^\d{4}-\d{2}-\d{2}$/.test(fixture.date) && fixture.fixture, 'Expected fixture provenance');
            const anchor = `${path.id}-${fixture.id}`;
            assert(/^[a-z0-9-]+$/.test(fixture.id) && !fixtures.has(anchor), `Invalid or duplicate fixture: ${anchor}`);
            fixtures.add(anchor);
            const report = localLink(fixture.report, 'Bench record');
            for (const [operation, [verdict, note]] of Object.entries(fixture.results)) {
                assert(Object.hasOwn(archive.operations, operation) && !excluded.has(operation), `Unexpected operation: ${operation}`);
                assert(Object.hasOwn(verdicts, verdict) && note, `Invalid outcome for ${operation}`);
            }
            const cells = operations.map(([operation]) => {
                if (excluded.has(operation)) return 'N/E';
                const observed = fixture.results[operation];
                return observed ? verdicts[observed[0]] : 'Open';
            });
            lines.push(`| [${target.name} · ${path.transport} via ${path.interface}](#${anchor}) | ${cells.join(' | ')} |`);
            const entries = byTarget.get(target.id) ?? [];
            entries.push(`[${path.interface}](#${anchor})`);
            byTarget.set(target.id, entries);
            const build = fixture.build ? ` · Build \`${fixture.build}\`` : '';
            details.push('', `<a id="${anchor}"></a>`, `#### ${target.name} · ${fixture.fixture}`, '',
                `${fixture.date}${build} · ${report}`, '',
                ...operations.filter(([operation]) => fixture.results[operation]).map(([operation, title]) => {
                    const [verdict, note] = fixture.results[operation];
                    return `- **${title}** · ${verdicts[verdict]}. ${note}`;
                }));
        }
        if (!path.fixtures.length) {
            const cells = operations.map(([operation]) => excluded.has(operation) ? 'N/E' : 'Open');
            lines.push(`| ${path.transport}, ${path.interface} | ${cells.join(' | ')} |`);
        }
    }

    lines.push(...details, '', '### Debug paths awaiting integration', '',
        'The raw JTAG scan paths cover TAP transport. Arm JTAG-DP, RISC-V JTAG DTM, and Xtensa core-debug workflows have no native target adapter in this inventory. Physical target reset and SWO trace are outside the covered workflows.',
        '', '## Coverage by architecture and target', '',
        'Offline suite links may cover only profile selection or selected behavior. A bench record for one target carries no coverage credit for other targets.');
    for (const architecture of matrix.architectures) {
        lines.push('', `### ${architecture.id}`, '',
            `[Architecture inventory](${emulatorBase}${architecture.instructionInventory}) · [Native C core suite](${emulatorBase}${architecture.offlineSuite})`,
            '', '| Target | Native C | WASM | Native probe bench evidence |', '| --- | --- | --- | --- |');
        for (const device of matrix.devices.filter(device => device.architecture === architecture.id)) {
            const native = offlineTestLink(device, 'native-c', emulatorBase, device.offlineTests?.['native-c']?.scope);
            const wasm = offlineTestLink(device, 'wasm', emulatorBase, device.offlineTests?.wasm?.scope);
            lines.push(`| [${device.name}](${emulatorBase}${device.inventory}) | ${native} | ${wasm} | ${byTarget.get(device.id)?.join(' · ') ?? 'Unrecorded'} |`);
        }
    }
    for (const architecture of new Set((archive.probeTargets ?? []).map(target => target.architecture))) {
        lines.push('', `### ${architecture}`, '', '| Target | Native C | WASM | Native probe bench evidence |',
            '| --- | --- | --- | --- |');
        for (const target of archive.probeTargets.filter(target => target.architecture === architecture)) {
            lines.push(`| ${target.name} | — | — | ${byTarget.get(target.id)?.join(' · ') ?? 'Unrecorded'} |`);
        }
    }
    return lines.join('\n') + '\n';
}

module.exports = {renderProbeCoverage};
