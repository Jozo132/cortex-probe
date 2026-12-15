import test from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const wasmAvailable = existsSync(resolve(import.meta.dirname,'../../tools/cortex-emu/wasm/dist/cortex_emu.wasm'));
const available = wasmAvailable && spawnSync('arm-none-eabi-gcc',['--version']).status === 0;
test('MM32 SRAM programs reproduce silicon signatures', {skip:!available}, () => {
    execFileSync(process.execPath,[resolve(import.meta.dirname,'../cli/mm32-sweep.js')],{timeout:30000});
});

test('MM32 replay matches isolated input and peripheral reset observations', {skip:!wasmAvailable}, () => {
    execFileSync(process.execPath,[resolve(import.meta.dirname,'../cli/mm32-input-sweep.js'),'--replay'],{timeout:30000});
});
