'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

if (process.versions.node.split('.')[0] !== '22') throw new Error('Local CI requires Node 22');
const windows = process.platform === 'win32';
function run(command, ...args) {
    const result = spawnSync(command, args, { stdio: 'inherit', shell: windows && command === 'npm.cmd' });
    if (result.error) throw result.error;
    if (result.status !== 0) process.exit(result.status || 1);
}
const npm = (...args) => run(windows ? 'npm.cmd' : 'npm', '--prefix', 'host', ...args);
const jobs = {
    native() {
        run('cmake', '-S', 'tests', '-B', 'build-tests');
        run('cmake', '--build', 'build-tests', '--config', 'Debug');
        run('ctest', '--test-dir', 'build-tests', '--build-config', 'Debug', '--output-on-failure');
        npm('run', 'test:emu');
        run(process.execPath, '--test', 'tests/git-checks.test.cjs');
    },
    host() {
        run(process.execPath, 'tools/cortex-emu/scripts/build.js');
        npm('ci');
        npm('test');
        run(process.execPath, '--test', 'tests/macro_timed_sdk.test.mjs');
    },
    firmware() {
        const sdk = process.env.PICO_SDK_PATH;
        if (!sdk || !fs.existsSync(path.join(sdk, 'external', 'pico_sdk_import.cmake'))) {
            throw new Error('Set PICO_SDK_PATH to a Pico SDK 2.2.0 checkout with the TinyUSB submodule initialized');
        }
        const sdkOption = `-DPICO_SDK_PATH=${path.resolve(sdk)}`;
        run('cmake', '-S', '.', '-B', 'build', '-G', 'Ninja', sdkOption,
            '-DPROBE_PROFILE=blackpill-standalone', '-DPROBE_SYSTEM_WATCHDOG=OFF', '-DPROBE_MACRO_STORE_SERIAL=');
        run('cmake', '--build', 'build');
        const candidate = 'build/macro-store-ci';
        run('cmake', '-S', '.', '-B', candidate, '-G', 'Ninja', sdkOption,
            '-DPROBE_PROFILE=blackpill-bluepill-profile-a', '-DPROBE_SYSTEM_WATCHDOG=OFF',
            '-DPROBE_MACRO_STORE_SERIAL=0123456789ABCDEF');
        run('cmake', '--build', candidate);
        run(process.execPath, '--input-type=module', '--eval',
            'import { readFileSync } from "node:fs"; import { validateUf2 } from "./host/src/install.js";' +
            'for (const file of process.argv.slice(1)) console.log(file, validateUf2(readFileSync(file), 2 * 1024 * 1024));',
            'build/cortex_probe.uf2', `${candidate}/cortex_probe.uf2`);
    }
};

const selection = process.argv.slice(2);
for (const name of selection.length ? selection : Object.keys(jobs)) {
    if (!Object.hasOwn(jobs, name)) throw new Error(`Unknown CI job: ${name}`);
    console.log(`CI: ${name}`);
    jobs[name]();
}