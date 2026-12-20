'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {patch,render,ratio} = require('./coverage.cjs');
const source = require('../tools/cortex-emu/coverage/mcu-matrix.json');
const unified = require('../tools/cortex-emu/coverage/unified-support-matrix.json');
const evidence = require('../evidence/stm32f103/profile-a-gpio-af-summary-20261205.json');
const a = '<!-- hardware-coverage:start -->', b = '<!-- hardware-coverage:end -->';

test('patch preserves surrounding text, CRLF and repeated updates', () => {
    const doc = 'prefix\r\n'+a+'\r\nold\r\n'+b+'\r\nsuffix';
    const result = patch(doc,'one\ntwo');
    assert.equal(result,doc.replace('old','\r\none\r\ntwo\r\n'));
    assert.equal(patch(result,'one\ntwo'),result);
    for (const invalid of ['',a,b,b+a,a+a+b,a+b+b]) assert.throws(()=>patch(invalid,''));
});

test('missing entries differ from unverified entries', () => {
    assert.equal(ratio([]),'·');
    assert.equal(ratio(['unimplemented','partial','implemented','verified'].map(status=>({status}))),'1/4');
    assert.throws(()=>ratio([{status:'unknown'}]));
});

test('new targets propagate and inconsistent totals fail', () => {
    const m = structuredClone(source);
    m.mcus.push({...m.mcus[0],id:'fixture',name:'Test MCU'});
    assert.match(render(m,evidence,'test',unified),/Test MCU/);
    const bad = structuredClone(evidence);
    bad.baseline566.frames++;
    assert.throws(()=>render(m,bad,'test',unified),/totals/);
    m.mcus.push(m.mcus[0]);
    assert.throws(()=>render(m,evidence,'test',unified));
});

test('MM32 cases stay synchronized with the signature archive', () => {
    const {renderMm32} = require('./coverage-sources.cjs');
    const signatures = require('../host/tests/mm32-silicon.json');
    assert.match(renderMm32(signatures), /30 archived silicon signatures/);
    assert.throws(() => renderMm32({...signatures, FUTURE: '0'}), /Review MM32 coverage claims/);
});

test('CH32V003 report combines pinned emulator coverage with bench observations', () => {
    const {renderCh32} = require('./coverage-sources.cjs');
    const archive = require('../evidence/ch32v003/probe-coverage.json');
    const output = renderCh32(archive, unified);
    assert.match(output, /Recorded CH32V003 results/);
    assert.match(output, /4,096 DATA0 pairs with 0 mismatches/);
    assert.match(output, /Branch loop 512 vs\. 384/);
    assert.match(output, /datasheet-estimated/);
    assert.throws(() => renderCh32(archive, {...unified, devices: []}), /pinned unified inventory/);
    const malformed = structuredClone(archive);
    malformed.spiFrames.mismatches = malformed.spiFrames.decoded + 1;
    assert.throws(() => renderCh32(malformed, unified), /mismatch count/);
});

test('both device inventories reach the hardware report even without bench evidence', () => {
    const revision = 'pinned-revision';
    const output = render(source, evidence, revision, unified);
    assert.match(output, /STM32F103C8/);
    for (const device of unified.devices.filter(device => device.architecture !== 'cortex-m')) {
        assert.ok(output.includes(`[${device.name}](https://github.com/Jozo132/cortex-emu/blob/${revision}/${device.inventory})`));
    }
    assert.match(output, /ESP8266.*Unrecorded/);
});
