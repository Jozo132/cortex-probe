'use strict';

const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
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
function carrierReplay(wide) {
    const sdk = process.env.PICO_SDK_PATH;
    if (!sdk || !fs.existsSync(path.join(sdk, 'external', 'pico_sdk_import.cmake'))) {
        throw new Error('Set PICO_SDK_PATH to a Pico SDK 2.2.0 checkout with TinyUSB initialized');
    }
    const rom = process.env.RP2350_ROM || 'build/rp2350-rom/A2.bin';
    const symbols = process.env.RP2350_ROM_ELF || 'build/rp2350-rom/A2-arm.elf';
    for (const [file, expected] of [
        [rom, '196c503fbb17b2ad21a1f496574786af698f9376af9a5f79e5e75293c9e12191'],
        [symbols, '2e6c18e80a970f920e318282d4764efed25b6d5311c96f8b6b0129608b2bf2c5'],
    ]) {
        if (!fs.existsSync(file) || createHash('sha256').update(fs.readFileSync(file)).digest('hex') !== expected) {
            throw new Error(`Missing or mismatched RP2350 A2 replay input: ${file}`);
        }
    }
    const output = 'build/center-carrier-emu';
    run(process.execPath, 'tools/cortex-emu/scripts/build.js');
    run('cmake', '-S', '.', '-B', output, '-G', 'Ninja', `-DPICO_SDK_PATH=${path.resolve(sdk)}`,
        '-DPROBE_PROFILE=blackpill-bluepill-profile-a', '-DPROBE_SYSTEM_WATCHDOG=OFF',
        '-DPROBE_MACRO_STORE_SERIAL=', '-DPROBE_BENCH_STORE_SERIAL=', '-DPROBE_BUILD_ID=center-carrier-emu');
    run('cmake', '--build', output, '--target', 'cortex_probe');
    run('make', '-f', 'targets/stm32f103c8/sram-agent/Makefile', `OUT_DIR=${output}`, 'carrier', 'carrier-virtual');
    run(process.execPath, 'tests/replay_rp2350_pad_timing.cjs', `${output}/cortex_probe.elf`, rom, symbols,
        `${output}/carrier-virtual`, ...(wide ? ['--sweep'] : []));
}
const jobs = {
    native() {
        run('cmake', '-S', 'tests', '-B', 'build-tests');
        run('cmake', '--build', 'build-tests', '--config', 'Debug');
        run('ctest', '--test-dir', 'build-tests', '--build-config', 'Debug', '--output-on-failure');
        npm('run', 'test:emu');
        run(process.execPath, '--test', 'tests/macro_timed_sdk.test.mjs');
        run(process.execPath, '--test', 'tests/git-checks.test.cjs');
    },
    host() {
        run(process.execPath, 'tools/cortex-emu/scripts/build.js');
        npm('ci');
        npm('test');
    },
    pinout() {
        run(process.execPath, '--test', 'host/tests/pinout.test.js', 'host/tools/pinout-catalogue.check.mjs');
        run(process.execPath, 'host/tools/pinout-sweep.mjs');
        const packageManager = windows ? 'npm.cmd' : 'npm';
        run(packageManager, '--prefix', 'tools/pinout_tool', 'ci');
        run(packageManager, '--prefix', 'tools/pinout_tool', 'test', '--',
            'test/headless-pinout.test.ts', 'test/datasource.test.ts', 'test/mcu-matcher.test.ts', 'test/mcu-json-v2.test.ts');
        run(packageManager, '--prefix', 'tools/pinout_tool', 'run', 'build');
    },
    firmware() {
        const sdk = process.env.PICO_SDK_PATH;
        if (!sdk || !fs.existsSync(path.join(sdk, 'external', 'pico_sdk_import.cmake'))) {
            throw new Error('Set PICO_SDK_PATH to a Pico SDK 2.2.0 checkout with the TinyUSB submodule initialized');
        }
        const sdkOption = `-DPICO_SDK_PATH=${path.resolve(sdk)}`;
        run('cmake', '-S', '.', '-B', 'build', '-G', 'Ninja', sdkOption,
            '-DPROBE_PROFILE=blackpill-standalone', '-DPROBE_SYSTEM_WATCHDOG=OFF', '-DPROBE_MACRO_STORE_SERIAL=', '-DPROBE_BENCH_STORE_SERIAL=');
        run('cmake', '--build', 'build');
        const candidate = 'build/macro-store-ci';
        run('cmake', '-S', '.', '-B', candidate, '-G', 'Ninja', sdkOption,
            '-DPROBE_PROFILE=blackpill-bluepill-profile-a', '-DPROBE_SYSTEM_WATCHDOG=OFF',
            '-DPROBE_MACRO_STORE_SERIAL=0123456789ABCDEF', '-DPROBE_BENCH_STORE_SERIAL=');
        run('cmake', '--build', candidate);
        const benchCandidate = 'build/bench-store-ci';
        run('cmake', '-S', '.', '-B', benchCandidate, '-G', 'Ninja', sdkOption,
            '-DPROBE_PROFILE=blackpill-connected', '-DPROBE_SYSTEM_WATCHDOG=OFF',
            '-DPROBE_MACRO_STORE_SERIAL=', '-DPROBE_BENCH_STORE_SERIAL=0123456789ABCDEF');
        run('cmake', '--build', benchCandidate);
        const runtimeCandidate = 'build/runtime-ci';
        run('cmake', '-S', '.', '-B', runtimeCandidate, '-G', 'Ninja', sdkOption,
            '-DPROBE_PROFILE=blackpill-connected', '-DPROBE_BUILD_ID=runtime-ci',
            '-DPROBE_MACRO_STORE_SERIAL=', '-DPROBE_BENCH_STORE_SERIAL=');
        run('cmake', '--build', runtimeCandidate);
        run(process.execPath, '--input-type=module', '--eval',
            'import { readFileSync } from "node:fs"; import { validateUf2 } from "./host/src/install.js";' +
            'for (const file of process.argv.slice(1)) console.log(file, validateUf2(readFileSync(file), 2 * 1024 * 1024));',
            'build/cortex_probe.uf2', `${candidate}/cortex_probe.uf2`, `${benchCandidate}/cortex_probe.uf2`,
            `${runtimeCandidate}/cortex_probe.uf2`);
    },
    carrier() { carrierReplay(false); },
    'carrier-sweep'() { carrierReplay(true); },
};

const selection = process.argv.slice(2);
for (const name of selection.length ? selection : ['native', 'host', 'firmware']) {
    if (!Object.hasOwn(jobs, name)) throw new Error(`Unknown CI job: ${name}`);
    console.log(`CI: ${name}`);
    jobs[name]();
}
