'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {patch,render,ratio} = require('./coverage.cjs');
const {renderProbeCoverage} = require('./probe-coverage.cjs');
const {existsSync} = require('node:fs');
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
    const m = structuredClone(unified);
    m.devices.push({...m.devices[0],id:'fixture',name:'Test MCU'});
    assert.match(render(source,evidence,'test',m),/Test MCU/);
    const bad = structuredClone(evidence);
    bad.baseline566.frames++;
    assert.throws(()=>render(source,bad,'test',m),/totals/);
    m.devices.push(m.devices[0]);
    assert.throws(()=>render(source,evidence,'test',m),/Duplicate device/);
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
    assert.match(output, /17 of 18 recorded windows/);
    assert.match(output, /partial-silicon-calibration/);
    assert.throws(() => renderCh32(archive, {...unified, devices: []}), /pinned unified inventory/);
    const malformed = structuredClone(archive);
    malformed.spiFrames.mismatches = malformed.spiFrames.decoded + 1;
    assert.throws(() => renderCh32(malformed, unified), /mismatch count/);
});

test('one hardware device table spans the pinned unified inventory', () => {
    const revision = 'pinned-revision';
    const output = render(source, evidence, revision, unified);
    assert.equal(output.match(/\| Target \| Architecture \| Core \| CPU features \| Peripherals \| AF routes \| Peripheral gaps \|/g).length, 1);
    for (const device of unified.devices) {
        assert.ok(output.includes(`[${device.name}](https://github.com/Jozo132/cortex-emu/blob/${revision}/${device.inventory})`));
    }
    assert.match(output, /STM32F103C8.*6\/7 \| 18\/30 \| 18\/24 \| 12/);
    assert.match(output, /STM32F103C8.*silicon-calibrated-recorded/);
    assert.match(output, /STM32F401RC.*partial-silicon-calibration/);
    assert.match(output, /ESP8266.*4\/10 \| — \| 6/);
    assert.match(output, /\| Native C \| WASM \| Silicon agreement \|/);
    assert.match(output, /STM32F401RC.*#stm32f401rc-native-c\).*#stm32f401rc-wasm\)/);
    assert.match(output, /ESP32 \(Original\).*\| xtensa \| LX6 \|/);
});

test('CH32V003 AF coverage shows fixture observations against the pinned route inventory', () => {
    const {renderCh32Af} = require('./coverage-sources.cjs');
    const archive = require('../evidence/ch32v003/af-calibration.json');
    const output = renderCh32Af(archive, unified);
    assert.match(output, /49\/97 pin\/selector entries observed on silicon/);
    assert.throws(() => renderCh32Af({...archive, routesObserved: {TIM1: 100}}, unified), /exceeds/);
});

test('probe report gives every architecture and target a row while preserving native debug outcomes', () => {
    const archive = require('../evidence/probe-qualification.json');
    const output = renderProbeCoverage(archive, unified, 'pinned/', file => existsSync(file));
    for (const architecture of unified.architectures) assert.ok(output.includes(`### ${architecture.id}\n`));
    for (const device of unified.devices) assert.ok(output.includes(`[${device.name}](pinned/${device.inventory})`));
    assert.match(output, /STM32G431CB.*Profile selection and inventory checks.*\| — \| Unrecorded/);
    assert.match(output, /CH32V003.*#ch32v003-native-c\).*#ch32v003-wasm\)/);
    assert.match(output, /ESP8266.*Unrecorded/);
    assert.match(output, /STM32F103C8 · JTAG via Master.*Limited.*N\/E/);
    assert.match(output, /STM32F103C8 · JTAG via Explicit CMSIS-DAP.*Limited.*N\/E/);
    assert.match(output, /ardulink-swio-gp16-ch32v003\).*Observed \| Open/);
    assert.match(output, /tests\/test_minichlink_detach\.c/);
    assert.match(output, /Patched minichlink passed five detach cycles/);
    assert.match(output, /first-party-gdb-swio-gp16-ch32v003\).*Observed \| Open/);
    assert.match(output, /first-party-gdb-swd-profile-a2-f103\).*Observed \| Open/);
    assert.match(output, /GDB hardware-stepped two Thumb instructions/);
    assert.match(output, /N76E003AT20 · Nuvoton ICP via Master CDC.*Observed \| Observed \| N\/E/);
    assert.match(output, /### mcs51[\s\S]*N76E003AT20.*#n76e003-native-c\).*#n76e003-wasm\)/);

    const malformed = structuredClone(archive);
    malformed.paths[0].fixtures[0].results.breakpoints = ['observed', 'contradictory status'];
    assert.throws(() => renderProbeCoverage(malformed, unified, 'pinned/', () => true), /Unexpected operation/);
    malformed.paths[0].fixtures[0].target = 'unknown-target';
    assert.throws(() => renderProbeCoverage(malformed, unified, 'pinned/', () => true), /Unknown probe target/);
});
