import { CortexProbe } from "../../host/src/index.js";
import { SwdMemory } from "../../host/src/swd.js";
import { createStm32Programmer } from "../../host/src/stm32-programmer.js";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";

const [serial,uid,wicro,confirm] = process.argv.slice(2);
assert.match(serial,/^[a-f0-9]{16}$/i);
assert.match(uid,/^[a-f0-9]{24}$/);
assert.equal(confirm,"--write-profile-a2");
const mirror = process.argv[6] === "mirror";
assert(!process.argv[6] || mirror);
const {StLinkProbe} = await import(pathToFileURL(resolve(wicro,"packages/programmers/src/stlink.js")));
const dir = mkdtempSync(resolve(tmpdir(),"a2-"));
const probe = await CortexProbe.connect({serial});
const memory = new SwdMemory(probe);
try {
    const elf = resolve(dir,"fixture.elf"), bin = resolve(dir,"fixture.bin");
    execFileSync("arm-none-eabi-gcc",["-mcpu=cortex-m3","-mthumb","-Os","-ffreestanding","-nostdlib",
        "-Wl,--build-id=none","-T",mirror ? "modules/tests/mirror.ld" : "targets/stm32f103c8/experiments/adc1-publication.ld",
        mirror ? "modules/tests/mirror.c" : "modules/tests/profile-a2.c","-lgcc","-o",elf],{cwd:resolve(import.meta.dirname,"../..")});
    execFileSync("arm-none-eabi-objcopy",["-O","binary",elf,bin]);
    const image = readFileSync(bin);
    assert(image.length <= (mirror ? 4096 : 1024));
    assert.deepEqual(await probe.system.getPinoutRoutes(),{swdio:16,swclk:17,outputs:0});
    await memory.open();
    const programmer = createStm32Programmer(StLinkProbe,memory,image,()=>{},{flashStatusPolling:true});
    const target = await programmer.identify();
    assert.equal(target.uid,uid);
    if (!(await memory.readMemory(0x08000000,image.length)).equals(image))
        await programmer.writeFlash(image,{capacity:target.capacity,expectedUid:uid});
    else await programmer.resetAndRun();
    assert((await memory.readMemory(0x08000000,image.length)).equals(image));
    assert((await memory.read32(0x40022010)) & 0x80);
    assert.equal(await memory.read32(0x20000000),mirror ? 0xa2cafe0b : 0xa2cafe04);
    assert.equal((await memory.read32(0x40010818)) & 0x1000c,0x1000c);
    assert.equal((await memory.read32(0x40010800)) & 0xfffff,0x28822);
    console.log({uid,bytes:image.length,sha256:createHash("sha256").update(image).digest("hex")});
} finally {
    await probe.close();
    rmSync(dir,{recursive:true,force:true});
}
