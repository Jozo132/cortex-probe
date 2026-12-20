'use strict';

const fs = require('node:fs');
const {execFileSync} = require('node:child_process');
const path = require('node:path');
const assert = require('node:assert/strict');
const {renderMm32, renderCh32} = require('./coverage-sources.cjs');
const {renderNonCortexDevices} = require('../tools/cortex-emu/scripts/unified-matrix.cjs');
const root = path.resolve(__dirname, '..');
const submodule = 'tools/cortex-emu';
const inventory = 'coverage/mcu-matrix.json';
const unified = 'coverage/unified-support-matrix.json';
const mm32 = 'host/tests/mm32-silicon.json';
const ch32 = 'evidence/ch32v003/probe-coverage.json';
const evidence = 'evidence/stm32f103/profile-a-gpio-af-summary-20261205.json';
const begin = '<!-- hardware-coverage:start -->';
const end = '<!-- hardware-coverage:end -->';
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const inventoryUrl = revision => 'https://github.com/Jozo132/cortex-emu/blob/' + revision;
const groups = {
    GPIO: /^(GPIO|PORT|IO_BANK|SIO$)/,
    Timer: /^(TIM|GPT|AGT|PWM)/,
    Serial: /^(U(S)?ART|LPUART|SCI|SPI|I2C|IIC)/,
    Analog: /^(ADC|DAC)/,
    DMA: /^(DMA|HPDMA|GPDMA)/,
    CRC: /^CRC/
};
function ratio(items) {
    assert(Array.isArray(items));
    for (const x of items) assert(['verified','implemented','partial','unimplemented'].includes(x.status), 'Unknown inventory status');
    return items.length ? items.filter(x => x.status === 'verified').length + '/' + items.length : '·';
}
function render(matrix, report, revision, unifiedMatrix) {
    assert.equal(matrix.schemaVersion, 1);
    assert.equal(report.schemaVersion, 1);
    assert(matrix.mcus.length && new Set(matrix.mcus.map(m => m.id)).size === matrix.mcus.length);
    const lines = [
        '**' + matrix.mcus.length + ' Cortex-M profiles** · [Coverage specification](docs/hardware-coverage.md) · [Cortex-M inventory](' + inventoryUrl(revision) + '/' + inventory + ') · [Unified inventory](' + inventoryUrl(revision) + '/' + unified + ')',
        '',
        'Each fraction counts entries marked `verified` out of the entries listed in the pinned Cortex-M inventory. The last column counts peripheral entries without that label. Recorded bench results appear below.',
        '',
        '| Target | Core | CPU features | Peripherals | AF routes | Peripheral gaps |',
        '| --- | --- | ---: | ---: | ---: | ---: |'
    ];
    const detail = [];
    for (const m of matrix.mcus) {
        assert(m.id && m.name && m.coreEnum.startsWith('CORTEX_EMU_CORE_'));
        const name = m.name.replaceAll('|', '&#124;');
        const core = m.coreEnum.slice('CORTEX_EMU_CORE_'.length).replace('PLUS','+');
        const gap = m.peripherals.filter(x => x.status !== 'verified').length;
        lines.push('| ' + [name, core, ratio(m.cpuFeatures), ratio(m.peripherals), ratio(m.alternateFunctions), gap].join(' | ') + ' |');
        const cells = Object.values(groups).map(re => ratio(m.peripherals.filter(p => re.test(p.id))));
        detail.push('| ' + [name, ...cells].join(' | ') + ' |');
    }
    lines.push('', '<details>', '<summary>Compare selected peripheral groups by MCU</summary>', '',
        'A dot means no entry in this group. Serial includes UART, USART, SCI, SPI and I²C. Expand each target’s inventory for specific instances and modes.',
        '', '| Target | ' + Object.keys(groups).join(' | ') + ' |', '| --- |' + ' ---: |'.repeat(Object.keys(groups).length),
        ...detail, '', '</details>', '',
        '### RISC-V and Xtensa device coverage', '',
        'Peripheral fractions count listed emulator blocks marked `implemented` or `verified`. RISC-V CPU counts are configured extensions. Xtensa fractions count implemented or verified instruction groups among those applicable to each variant.', '',
        renderNonCortexDevices(unifiedMatrix, inventoryUrl(revision) + '/'), '',
        '### Recorded STM32F103 Profile A results', '',
        '[Archived evidence](' + evidence + ') from ' + report.date + ' against Cortex-emu `' + report.cortexEmuAfter.slice(0,8) + '`. Repeated controls count toward replay totals. Each row has its own denominator.',
        '', '| Campaign | Unit | Matched | Mismatch | Inconclusive | Blocked | Untested | Unsupported |',
        '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |');
    function row(name, unit, total, counts) {
        assert(counts.every(n => Number.isSafeInteger(n) && n >= 0));
        assert.equal(counts.reduce((a,b) => a+b,0), total, 'Campaign totals disagree');
        lines.push('| ' + [name,unit,counts[0]+'/'+total,...counts.slice(1)].join(' | ') + ' |');
    }
    for (const [label, run] of [['GPIO/AF', report.primary], ['Held-out GPIO/AF', report.heldOut]]) {
        const c = run.replay.counts;
        row(label, 'Cases', run.throughput.totalCases, [c.match,c.mismatch,c.inconclusive,0,0,0]);
    }
    const a = report.primary.replay.matrixOutcomes;
    const counts = [a.match,a.mismatch,a.inconclusive,a.blocked,a.untested,0];
    row('GPIO/AF alone','Routes',counts.reduce((x,y)=>x+y),counts);
    const b = report.baseline566;
    row('Baseline','Frames',b.frames,[b.matches,b.mismatches,b.inconclusive,0,0,b.unsupported]);
    assert(Number.isSafeInteger(a.timingQualified) && a.timingQualified >= 0 && a.timingQualified <= a.match);
    lines.push('', 'The primary campaign records **' + a.timingQualified + ' timing-qualified routes**. These overlap functional results. See the [route breakdown](docs/profile-a-gpio-af-20261205.md) for the separate ADC campaign.');
    return lines.join('\n');
}
function patch(txt, body) {
    const start = txt.indexOf(begin), stop = txt.indexOf(end);
    assert(start >= 0 && stop > start && start === txt.lastIndexOf(begin) && stop === txt.lastIndexOf(end), 'Expected one ordered coverage marker pair');
    return txt.slice(0,start+begin.length) + ('\n\n'+body+'\n\n').replaceAll('\n',txt.includes('\r\n')?'\r\n':'\n') + txt.slice(stop);
}
function refresh(check) {
    const old = read('README.md');
    const revision = execFileSync('git',['-C',root,'rev-parse',':' + submodule],{encoding:'utf8'}).trim();
    const fromEmulator = file => JSON.parse(execFileSync('git',
        ['-C',path.join(root,submodule),'show',revision + ':' + file],{encoding:'utf8'}));
    const matrix = fromEmulator(inventory);
    const unifiedMatrix = fromEmulator(unified);
    const next = patch(old,[
        render(matrix,JSON.parse(read(evidence)),revision,unifiedMatrix),
        renderMm32(JSON.parse(read(mm32))),
        renderCh32(JSON.parse(read(ch32)),unifiedMatrix),
        'Refresh with `node scripts/coverage.cjs --write` or run `node scripts/coverage.cjs --watch` while editing.'
    ].join('\n\n'));
    if (old === next) return;
    if (check) throw Error('Stale coverage. Run node scripts/coverage.cjs --write');
    fs.writeFileSync(path.join(root,'README.md'),next);
    console.log('Updated README hardware coverage');
}
if (require.main === module) {
    const mode = process.argv[2] || '--check';
    assert(['--check','--write','--watch'].includes(mode));
    refresh(mode === '--check');
    if (mode === '--watch') {
        const index = execFileSync('git',['-C',root,'rev-parse','--path-format=absolute','--git-path','index'],{encoding:'utf8'}).trim();
        for (const file of [path.join(root,evidence),path.join(root,mm32),path.join(root,ch32),path.join(root,'README.md'),index]) {
            fs.watchFile(file,{interval:500},() => {
                try { refresh(false); } catch (e) { console.error(e.message); }
            });
        }
    }
}
module.exports = {patch,render,ratio};
