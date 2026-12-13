import { CortexProbe } from '../src/index.js';
import { SwdMemory } from '../src/swd.js';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';

// A bounded, destructive SRAM test. Flash and option bytes are never written.
const serial = process.argv[2];
if (!serial) throw Error('Supply probe serial');
const probe = await CortexProbe.connect({serial});
const memory = new SwdMemory(probe);
let halted = false;
try {
    await memory.open({clockHz:50000});
    const cpuid = await memory.read32(0xe000ed00);
    const chip = await memory.read32(0x40013400);
    assert.equal(cpuid,0x410cc200, 'Unexpected core');
    assert.equal(chip,0x8c4350d1, 'Unexpected target');
    const flash = await memory.readMemory(0x08000000,16384);
    assert.deepEqual(await memory.readMemory(0x08000000,16384),flash);
    assert.deepEqual(await memory.readMemory(0,64),flash.subarray(0,64));
    await memory.write32(0xe000edf0,0xa05f0003);
    halted = true;
    if (!((await memory.read32(0xe000edf0)) & 0x20000)) throw Error('Core did not halt');
    const saved = await memory.readMemory(0x20000000,2048);
    try {
        for (const pattern of [0,0xffffffff,0xaaaaaaaa,0x55555555]) {
            const bytes=Buffer.alloc(2048);
            for (let i=0;i<bytes.length;i+=4) bytes.writeUInt32LE((pattern ^ i)>>>0,i);
            await memory.write32Block(0x20000000,bytes);
            assert.deepEqual(await memory.readMemory(0x20000000,2048),bytes);
        }
    } finally {
        await memory.write32Block(0x20000000,saved);
        assert.deepEqual(await memory.readMemory(0x20000000,2048),saved);
    }
    console.log(JSON.stringify({cpuid,chip,debugPort:memory.debugPortId,accessPort:memory.accessPortId,
        flashSha256:createHash('sha256').update(flash).digest('hex'),flashBytes:flash.length,
        flashReadback:'pass',bootAliasBytes:64,sramBytes:2048,sramPatterns:4,restored:true},null,2));
} finally {
    try { if (halted) await memory.write32(0xe000edf0,0xa05f0001); }
    finally { try { await memory.close(); } finally { await probe.close(); } }
}
