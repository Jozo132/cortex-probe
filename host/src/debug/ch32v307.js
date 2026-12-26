import { FLASH_BASE, inRange, waitFor } from "./flash.js";

const DATA0 = 0x04;
const DMCONTROL = 0x10;
const DMSTATUS = 0x11;
const ABSTRACTCS = 0x16;
const COMMAND = 0x17;
const ABSTRACTAUTO = 0x18;
const PROGBUF0 = 0x20;
const PROGBUF1 = 0x21;

const FCSR = 0x003;
const MSTATUS = 0x300;
const TSELECT = 0x7a0;
const TDATA1 = 0x7a1;
const TDATA2 = 0x7a2;
const DCSR = 0x7b0;
const DPC = 0x7b1;
const DCSR_STEP = 1 << 2;
const DCSR_EBREAKM = 1 << 15;
const MSTATUS_FS_MASK = 0x6000;
const MSTATUS_FS_DIRTY = 0x6000;

const RAM_BASE = 0x20000000;
const FLASH_PAGE = 4096;
const FLASH_FAST_PAGE = 256;
const FLASH_KEYR = 0x40022004;
const FLASH_OBKEYR = 0x40022008;
const FLASH_STATR = 0x4002200c;
const FLASH_CTLR = 0x40022010;
const FLASH_ADDR = 0x40022014;
const FLASH_OBR = 0x4002201c;
const FLASH_MODEKEYR = 0x40022024;
const OPTION_BASE = 0x1ffff800;
const FLASH_ERRORS = 0x14;
const FLASH_LOCK = 0x80;
const FLASH_FLOCK = 0x8000;
const FLASH_OPTWRE = 0x200;

const abi = [
    "zero", "ra", "sp", "gp", "tp", "t0", "t1", "t2",
    "fp", "s1", "a0", "a1", "a2", "a3", "a4", "a5",
    "a6", "a7", "s2", "s3", "s4", "s5", "s6", "s7",
    "s8", "s9", "s10", "s11", "t3", "t4", "t5", "t6"
];

const registers = [
    ...abi.map((name, index) => ({
        name,
        size: 32,
        available: true,
        ...(index === 2 ? { type: "data_ptr" } : {})
    })),
    { name: "pc", size: 32, type: "code_ptr" }
];

// CH32V307 configurable Flash/SRAM split from FLASH_OBR[9:8] (SRAM_CODE_MODE).
const sramCodeModes = [
    { flash: 192 * 1024, ram: 128 * 1024 },
    { flash: 224 * 1024, ram: 96 * 1024 },
    { flash: 256 * 1024, ram: 64 * 1024 },
    { flash: 288 * 1024, ram: 32 * 1024 }
];

export class Ch32v307Debug {
    id = "ch32v307";
    architecture = "riscv:rv32";
    feature = "org.gnu.gdb.riscv.cpu";
    registers = registers;
    #triggers = new Map(); // key -> slot
    #swBreakpoints = new Map(); // address -> original 16-bit halfword
    #maxTriggers = 0;

    constructor(probe, part, { flashSize = 256 * 1024, ramSize = 64 * 1024 } = {}) {
        this.probe = probe;
        this.part = part;
        this.flash = { type: "flash", start: FLASH_BASE, length: flashSize, blockSize: FLASH_PAGE };
        this.ram = { type: "ram", start: RAM_BASE, length: ramSize };
        this.memoryMap = [
            { ...this.flash, start: 0, physicalStart: FLASH_BASE },
            this.flash,
            this.ram
        ];
    }

    static async open(probe) {
        await probe.rvswd.begin({ watchdogMs: 30000 });
        try {
            const part = await probe.rvswd.read(0x7f);
            const family = part >>> 20;
            if (family !== 0x307 && family !== 0x305 && family !== 0x303 && family !== 0x203 && family !== 0x208) {
                throw new Error(`Unsupported WCH RVSWD part 0x${part.toString(16).padStart(8, "0")}`);
            }
            const target = new Ch32v307Debug(probe, part);
            if (family === 0x208) {
                target.id = "ch32v208";
                const wasHalted = await target.isHalted();
                try {
                    if (!wasHalted) await target.halt();
                    else {
                        await target.writeDmi(ABSTRACTAUTO, 0);
                        await target.writeDmi(ABSTRACTCS, 0x700);
                    }
                    const flacap = (await target.readMemory(0x1ffff7e0, 2)).readUInt16LE(0);
                    // CH32V208WBU6 has 128 KiB zero-wait main flash (ESIG_FLACAP reports 160 KiB).
                    const flashBytes = (flacap >= 32 && flacap <= 128) ? flacap * 1024 : 128 * 1024;
                    target.flash.length = flashBytes;
                    target.ram.length = 64 * 1024;
                    target.memoryMap[0].length = flashBytes;
                    target.memoryMap[1].length = flashBytes;
                    target.memoryMap[2].length = 64 * 1024;
                } finally {
                    if (!wasHalted) await target.resume();
                }
            } else if (family === 0x307) {
                const wasHalted = await target.isHalted();
                try {
                    if (!wasHalted) await target.halt();
                    else {
                        await target.writeDmi(ABSTRACTAUTO, 0);
                        await target.writeDmi(ABSTRACTCS, 0x700);
                    }
                    const obr = (await target.readMemory(FLASH_OBR, 4)).readUInt32LE(0);
                    const mode = sramCodeModes[(obr >> 8) & 3];
                    target.flash.length = mode.flash;
                    target.ram.length = mode.ram;
                    target.memoryMap[0].length = mode.flash;
                    target.memoryMap[1].length = mode.flash;
                    target.memoryMap[2].length = mode.ram;
                } finally {
                    if (!wasHalted) await target.resume();
                }
            }
            return target;
        } catch (error) {
            await probe.safety.release();
            throw error;
        }
    }

    async close() {
        await this.probe.safety.release();
    }

    #lastKeepalive = performance.now();

    async keepalive() {
        if (performance.now() - this.#lastKeepalive < 5000) return;
        await this.probe.safety.keepalive();
        this.#lastKeepalive = performance.now();
    }

    async readDmi(address) {
        await this.keepalive();
        return this.probe.rvswd.read(address);
    }

    async writeDmi(address, value) {
        await this.keepalive();
        await this.probe.rvswd.write(address, value >>> 0);
    }

    async batchDmi(ops) {
        await this.keepalive();
        return this.probe.rvswd.batch(ops);
    }

    async isHalted() {
        return Boolean((await this.readDmi(DMSTATUS)) & 0x300);
    }

    async halt() {
        await this.writeDmi(DMCONTROL, 0x80000001);
        await this.writeDmi(DMCONTROL, 0x80000001);
        await waitFor(() => this.isHalted(), Boolean, "CH32V307 halt");
        await this.writeDmi(DMCONTROL, 1);
        await this.writeDmi(ABSTRACTAUTO, 0);
        await this.writeDmi(ABSTRACTCS, 0x700);
        const dcsr = await this.#readRegister(DCSR);
        if (!(dcsr & DCSR_EBREAKM)) {
            await this.#writeRegister(DCSR, dcsr | DCSR_EBREAKM);
        }
    }

    async #command(command) {
        await this.writeDmi(COMMAND, command);
        const status = await waitFor(() => this.readDmi(ABSTRACTCS), value => !(value & 0x1000), "Abstract command");
        if (status & 0x700) {
            await this.writeDmi(ABSTRACTCS, 0x700);
            throw new Error(`CH32V307 abstract command failed (cmderr=${(status >> 8) & 7})`);
        }
    }

    async #readRegister(register) {
        await this.#command(0x00220000 | register);
        return this.readDmi(DATA0);
    }

    async #writeRegister(register, value) {
        await this.writeDmi(DATA0, value >>> 0);
        await this.#command(0x00230000 | register);
    }

    async readRegister(index) {
        if (index < 0 || index > 32) return null;
        return this.#readRegister(index === 32 ? DPC : 0x1000 | index);
    }

    async writeRegister(index, value) {
        if (index === 0 && value === 0) return;
        if (index <= 0 || index > 32) throw new RangeError("Unavailable CH32V307 register");
        await this.#writeRegister(index === 32 ? DPC : 0x1000 | index, value);
    }

    async readCsr(csr) {
        if (!Number.isInteger(csr) || csr < 0 || csr > 0xfff) throw new RangeError("Invalid RISC-V CSR");
        return this.#readRegister(csr);
    }

    async writeCsr(csr, value) {
        if (!Number.isInteger(csr) || csr < 0 || csr > 0xfff) throw new RangeError("Invalid RISC-V CSR");
        await this.#writeRegister(csr, value >>> 0);
    }

    async #ensureFpuEnabled() {
        const mstatus = await this.#readRegister(MSTATUS);
        if ((mstatus & MSTATUS_FS_MASK) === 0) {
            await this.#writeRegister(MSTATUS, (mstatus | MSTATUS_FS_DIRTY) >>> 0);
        }
    }

    async readFpuRegister(index) {
        await this.#ensureFpuEnabled();
        if (index === 32) return this.#readRegister(FCSR);
        if (!Number.isInteger(index) || index < 0 || index > 31) throw new RangeError("Invalid FPU register index");
        return this.#readRegister(0x1020 | index);
    }

    async writeFpuRegister(index, value) {
        await this.#ensureFpuEnabled();
        if (index === 32) return this.#writeRegister(FCSR, value >>> 0);
        if (!Number.isInteger(index) || index < 0 || index > 31) throw new RangeError("Invalid FPU register index");
        await this.#writeRegister(0x1020 | index, value >>> 0);
    }

    async #run(step, address) {
        if (address !== undefined) await this.#writeRegister(DPC, address);
        const dcsr = await this.#readRegister(DCSR);
        await this.#writeRegister(DCSR, step ? (dcsr | DCSR_STEP | DCSR_EBREAKM) : ((dcsr & ~DCSR_STEP) | DCSR_EBREAKM));
        await this.writeDmi(DMCONTROL, 0x40000001);
    }

    async resume(address) {
        await this.#run(false, address);
        await waitFor(() => this.readDmi(DMSTATUS), status => Boolean(status & 0x30c00), "CH32V307 resume");
        await this.writeDmi(DMCONTROL, 1);
    }

    async step(address) {
        await this.#run(true, address);
        await waitFor(() => this.isHalted(), Boolean, "CH32V307 single step");
        await this.writeDmi(DMCONTROL, 1);
        const dcsr = await this.#readRegister(DCSR);
        await this.#writeRegister(DCSR, dcsr & ~DCSR_STEP);
        if (((dcsr >> 6) & 7) !== 4) {
            throw new Error(`CH32V307 stopped without completing a single step (DCSR=0x${dcsr.toString(16)})`);
        }
    }

    async reset() {
        await this.writeDmi(DMCONTROL, 0x00000003);
        await waitFor(() => this.readDmi(DMSTATUS), status => Boolean(status & 0xc0000), "CH32V307 reset");
        await this.writeDmi(DMCONTROL, 0x00000001);
        await this.writeDmi(DMCONTROL, 0x10000001);
        await this.writeDmi(DMCONTROL, 0x00000001);
        await waitFor(() => this.readDmi(DMSTATUS), status => Boolean(status & 0xc00), "CH32V307 running after reset");
    }

    async #probeTriggers() {
        if (this.#maxTriggers > 0) return this.#maxTriggers;
        for (let slot = 0; slot < 8; slot++) {
            await this.#writeRegister(TSELECT, slot);
            if ((await this.#readRegister(TSELECT)) !== slot) break;
            const tdata1 = await this.#readRegister(TDATA1);
            if ((tdata1 >>> 28) === 0) break;
            this.#maxTriggers = slot + 1;
        }
        return this.#maxTriggers;
    }

    async #setTrigger(key, address, mcontrolBits) {
        if (this.#triggers.has(key)) return;
        const max = await this.#probeTriggers();
        const used = new Set(this.#triggers.values());
        let freeSlot = -1;
        for (let slot = 0; slot < max; slot++) {
            if (!used.has(slot)) { freeSlot = slot; break; }
        }
        if (freeSlot < 0) throw new Error("No free CH32V307 hardware trigger slots");
        await this.#writeRegister(TSELECT, freeSlot);
        // type=2 (bits 31:28), dmode=1 (bit 27), action=1 (enter debug, bits 15:12), m=1 (bit 6)
        const targetVal = (0x28001040 | mcontrolBits) >>> 0;
        await this.#writeRegister(TDATA1, targetVal);
        const readback = await this.#readRegister(TDATA1);
        if ((readback & mcontrolBits) !== mcontrolBits) {
            await this.#writeRegister(TDATA1, 0);
            throw new Error(`CH32V307 trigger slot ${freeSlot} does not support requested mode (wrote 0x${targetVal.toString(16)}, read 0x${readback.toString(16)})`);
        }
        await this.#writeRegister(TDATA2, address >>> 0);
        this.#triggers.set(key, freeSlot);
    }

    async #removeTrigger(key) {
        const slot = this.#triggers.get(key);
        if (slot === undefined) return;
        await this.#writeRegister(TSELECT, slot);
        await this.#writeRegister(TDATA1, 0);
        this.#triggers.delete(key);
    }

    async setBreakpoint(address) {
        await this.#setTrigger(`bp:${address >>> 0}`, address, 0x04); // execute=1
    }

    async removeBreakpoint(address) {
        await this.#removeTrigger(`bp:${address >>> 0}`);
    }

    async setWatchpoint(address, type = "write") {
        const bits = { read: 0x01, write: 0x02, access: 0x03 }[type];
        if (!bits) throw new RangeError(`Unsupported watchpoint type ${type}`);
        await this.#setTrigger(`wp:${type}:${address >>> 0}`, address, bits);
    }

    async removeWatchpoint(address, type = "write") {
        await this.#removeTrigger(`wp:${type}:${address >>> 0}`);
    }

    async setSoftwareBreakpoint(address) {
        if (address % 2 || !inRange(address, 2, this.ram.start, this.ram.length)) {
            throw new RangeError("Software breakpoints require a 2-byte aligned SRAM address");
        }
        if (this.#swBreakpoints.has(address)) return;
        const orig = (await this.readMemory(address, 2)).readUInt16LE(0);
        await this.#writeMemory(address, 0x9002, 2); // c.ebreak
        this.#swBreakpoints.set(address, orig);
    }

    async removeSoftwareBreakpoint(address) {
        const orig = this.#swBreakpoints.get(address);
        if (orig === undefined) return;
        await this.#writeMemory(address, orig, 2);
        this.#swBreakpoints.delete(address);
    }

    async clearBreakpoints() {
        const max = await this.#probeTriggers();
        for (let slot = 0; slot < max; slot++) {
            await this.#writeRegister(TSELECT, slot);
            await this.#writeRegister(TDATA1, 0);
        }
        this.#triggers.clear();
        for (const [address, orig] of this.#swBreakpoints) {
            await this.#writeMemory(address, orig, 2);
        }
        this.#swBreakpoints.clear();
    }

    async #withMemory(instruction, operation) {
        const addressReg = await this.#readRegister(0x1008);
        const valueReg = await this.#readRegister(0x1009);
        try {
            await this.batchDmi([
                { address: PROGBUF0, write: true, value: instruction },
                { address: PROGBUF1, write: true, value: 0x00019002 } // c.ebreak; c.nop
            ]);
            return await operation();
        } finally {
            try { await this.#writeRegister(0x1008, addressReg); }
            finally { await this.#writeRegister(0x1009, valueReg); }
        }
    }

    async readMemory(address, length) {
        if (!inRange(address, length, 0, 0x100000000)) throw new RangeError("Invalid CH32V307 memory read");
        if (!length) return Buffer.alloc(0);
        const ordinary = this.memoryMap.some(region => inRange(address, length, region.start, region.length));
        if (!ordinary && (length > 4 || ![1, 2, 4].includes(length) || address % length)) {
            throw new RangeError("Use an aligned byte, halfword or word MMIO read");
        }
        const start = ordinary ? address - (address % 4) : address;
        const end = ordinary ? Math.ceil((address + length) / 4) * 4 : address + length;
        const width = ordinary ? 4 : length;
        const instruction = { 1: 0x00044483, 2: 0x00045483, 4: 0x00042483 }[width]; // lbu/lhu/lw x9,0(x8)
        return this.#withMemory(instruction, async () => {
            const count = (end - start) / width;
            const ops = [];
            for (let i = 0; i < count; i++) {
                ops.push(
                    { address: DATA0, write: true, value: (start + i * width) >>> 0 },
                    { address: COMMAND, write: true, value: 0x00271008 }, // write x8 + postexec
                    { address: COMMAND, write: true, value: 0x00221009 }, // read x9
                    { address: DATA0, write: false }
                );
            }
            const words = await this.batchDmi(ops);
            const data = Buffer.alloc(end - start);
            for (let i = 0; i < count; i++) {
                data.writeUIntLE(words[i] % (2 ** (width * 8)), i * width, width);
            }
            return data.subarray(address - start, address - start + length);
        });
    }

    async writeMemory(address, data) {
        if (!inRange(address, data.length, this.ram.start, this.ram.length)) {
            throw new RangeError("Debug writes are limited to CH32V307 SRAM");
        }
        if (!data.length) return;
        // Fast batched word writes for aligned middle region
        let offset = 0;
        while (offset < data.length && (address + offset) % 4 !== 0) {
            await this.#writeMemory(address + offset, data[offset], 1);
            offset++;
        }
        const wordCount = Math.floor((data.length - offset) / 4);
        if (wordCount > 0) {
            await this.#withMemory(0x00942023, async () => { // sw x9, 0(x8)
                const ops = [];
                for (let i = 0; i < wordCount; i++) {
                    ops.push(
                        { address: DATA0, write: true, value: (address + offset + i * 4) >>> 0 },
                        { address: COMMAND, write: true, value: 0x00231008 }, // write x8
                        { address: DATA0, write: true, value: data.readUInt32LE(offset + i * 4) },
                        { address: COMMAND, write: true, value: 0x00271009 } // write x9 + postexec
                    );
                }
                await this.batchDmi(ops);
            });
            offset += wordCount * 4;
        }
        while (offset < data.length) {
            await this.#writeMemory(address + offset, data[offset], 1);
            offset++;
        }
    }

    async #writeMemory(address, value, width) {
        const instruction = { 1: 0x00940023, 2: 0x00941023, 4: 0x00942023 }[width]; // sb/sh/sw x9,0(x8)
        await this.#withMemory(instruction, async () => {
            await this.batchDmi([
                { address: DATA0, write: true, value: address >>> 0 },
                { address: COMMAND, write: true, value: 0x00231008 },
                { address: DATA0, write: true, value: value >>> 0 },
                { address: COMMAND, write: true, value: 0x00271009 }
            ]);
        });
    }

    async readOptionBytes() {
        const words = [];
        for (let i = 0; i < 4; i++) words.push(await this.readMemory(OPTION_BASE + i * 4, 4));
        const data = Buffer.concat(words);
        const bytes = [];
        for (let i = 0; i < 8; i++) bytes.push(data[i * 2]);
        return Buffer.from(bytes);
    }

    async writeOptionBytes(bytes) {
        if (!Buffer.isBuffer(bytes) || bytes.length !== 8) {
            throw new RangeError("CH32V307 option bytes must be an 8-byte Buffer");
        }
        if (!await this.isHalted()) throw new Error("Halt the CH32V307 before programming option bytes");
        const read32 = async addr => (await this.readMemory(addr, 4)).readUInt32LE(0);
        const write32 = (addr, val) => this.#writeMemory(addr, val, 4);
        const write16 = (addr, val) => this.#writeMemory(addr, val, 2);
        const ready = () => waitFor(() => read32(FLASH_STATR), s => !(s & 1), "CH32V307 option byte controller");

        await ready();
        try {
            if ((await read32(FLASH_CTLR)) & FLASH_LOCK) {
                await write32(FLASH_KEYR, 0x45670123);
                await write32(FLASH_KEYR, 0xcdef89ab);
            }
            if (!((await read32(FLASH_CTLR)) & FLASH_OPTWRE)) {
                await write32(FLASH_OBKEYR, 0x45670123);
                await write32(FLASH_OBKEYR, 0xcdef89ab);
            }
            if (!((await read32(FLASH_CTLR)) & FLASH_OPTWRE)) {
                throw new Error("CH32V307 option bytes stayed locked");
            }
            await write32(FLASH_STATR, FLASH_ERRORS | 0x20);
            // Erase option bytes (OPTER = 0x20, STRT = 0x40, OPTWRE = 0x200)
            await write32(FLASH_CTLR, FLASH_OPTWRE | 0x20);
            await write32(FLASH_CTLR, FLASH_OPTWRE | 0x60);
            await ready();
            // Program 8 option bytes (OPTPG = 0x10)
            await write32(FLASH_CTLR, FLASH_OPTWRE | 0x10);
            for (let i = 0; i < 8; i++) {
                const b = bytes[i];
                const hw = b | (((~b) & 0xff) << 8);
                await write16(OPTION_BASE + i * 2, hw);
                await ready();
            }
            await write32(FLASH_CTLR, 0);
        } finally {
            await write32(FLASH_CTLR, FLASH_LOCK);
        }
    }

    async setSramCodeMode(mode) {
        if (!Number.isInteger(mode) || mode < 0 || mode > 3) {
            throw new RangeError("SRAM_CODE_MODE must be 0..3 (0=192K/128K, 1=224K/96K, 2=256K/64K, 3=288K/32K)");
        }
        const ob = await this.readOptionBytes();
        // USER byte is ob[1]; bits [7:6] encode SRAM_CODE_MODE in USER option byte
        ob[1] = (ob[1] & 0x3f) | ((mode & 3) << 6);
        await this.writeOptionBytes(ob);
    }

    async programFast(address, data, { signal } = {}) {
        if (address % FLASH_FAST_PAGE || !Buffer.isBuffer(data) || data.length === 0 ||
            data.length % FLASH_FAST_PAGE || !inRange(address, data.length, FLASH_BASE, this.flash.length)) {
            throw new RangeError("Fast flash requires 256-byte aligned address and length within flash");
        }
        signal?.throwIfAborted();
        if (!await this.isHalted()) throw new Error("Halt the CH32V307 before programming flash");

        const read32 = async addr => (await this.readMemory(addr, 4)).readUInt32LE(0);
        const write32 = (addr, val) => this.#writeMemory(addr, val, 4);
        const ready = () => waitFor(() => read32(FLASH_STATR), s => !(s & 1), "CH32V307 fast flash");

        await ready();
        try {
            if ((await read32(FLASH_CTLR)) & FLASH_LOCK) {
                await write32(FLASH_KEYR, 0x45670123);
                await write32(FLASH_KEYR, 0xcdef89ab);
            }
            if ((await read32(FLASH_CTLR)) & FLASH_FLOCK) {
                await write32(FLASH_MODEKEYR, 0x45670123);
                await write32(FLASH_MODEKEYR, 0xcdef89ab);
            }
            if ((await read32(FLASH_CTLR)) & (FLASH_LOCK | FLASH_FLOCK)) {
                throw new Error("CH32V307 fast flash stayed locked");
            }
            await write32(FLASH_STATR, FLASH_ERRORS | 0x20);

            for (let offset = 0; offset < data.length; offset += FLASH_FAST_PAGE) {
                signal?.throwIfAborted();
                const pageAddr = address + offset;
                const page = data.subarray(offset, offset + FLASH_FAST_PAGE);
                if ((await this.readMemory(pageAddr, FLASH_FAST_PAGE)).equals(page)) continue;

                // 256-byte fast page erase (PAGE_ER = 0x20000, STRT = 0x40)
                await write32(FLASH_CTLR, 0x20000);
                await write32(FLASH_ADDR, pageAddr);
                await write32(FLASH_CTLR, 0x20040);
                await ready();
                await write32(FLASH_CTLR, 0);

                // 256-byte fast page program (PAGE_PG = 0x10000)
                await write32(FLASH_CTLR, 0x10000);
                await ready();

                // Load 64 words (256 bytes) directly into the 256-byte page buffer via batched RVSWD writes
                await this.#withMemory(0x00942023, async () => { // sw x9, 0(x8)
                    const ops = [];
                    for (let w = 0; w < 64; w++) {
                        ops.push(
                            { address: DATA0, write: true, value: (pageAddr + w * 4) >>> 0 },
                            { address: COMMAND, write: true, value: 0x00231008 },
                            { address: DATA0, write: true, value: page.readUInt32LE(w * 4) },
                            { address: COMMAND, write: true, value: 0x00271009 }
                        );
                    }
                    await this.batchDmi(ops);
                });
                await ready();

                // Trigger page program (PG_STRT = 0x200000)
                await write32(FLASH_ADDR, pageAddr);
                await write32(FLASH_CTLR, 0x210000);
                await ready();
                await write32(FLASH_CTLR, 0);

                if (!(await this.readMemory(pageAddr, FLASH_FAST_PAGE)).equals(page)) {
                    throw new Error(`CH32V307 fast flash verification failed at 0x${pageAddr.toString(16)}`);
                }
            }
        } finally {
            await write32(FLASH_CTLR, FLASH_LOCK | FLASH_FLOCK);
        }
    }

    async program(pages, { signal } = {}) {
        if (!pages.size) throw new RangeError("No flash pages to program");
        for (const [address, data] of pages) {
            if (address % FLASH_PAGE || !inRange(address, FLASH_PAGE, FLASH_BASE, this.flash.length) ||
                !Buffer.isBuffer(data) || data.length !== FLASH_PAGE) {
                throw new RangeError("Invalid CH32V307 flash page");
            }
        }
        signal?.throwIfAborted();
        if (!await this.isHalted()) throw new Error("Halt the CH32V307 before programming flash");

        // Resident RV32I 256-byte fast-page flash stub (PAGE_ER + PAGE_PG + PG_STRT + relock + ebreak).
        const stubWords = [
            0x400222b7, 0x00c2a303, 0x00137313, 0xfe031ce3, 0x0102a303, 0x08037393, 0x00038e63, 0x456703b7,
            0x12338393, 0x0072a223, 0xcdef93b7, 0x9ab38393, 0x0072a223, 0x0102a303, 0x000083b7, 0x007373b3,
            0x00038e63, 0x456703b7, 0x12338393, 0x0272a223, 0xcdef93b7, 0x9ab38393, 0x0272a223, 0x03400313,
            0x0062a623, 0x00c50e33, 0x09c57263, 0x00020337, 0x0062a823, 0x00a2aa23, 0x00020337, 0x04030313,
            0x0062a823, 0x00c2a303, 0x00137393, 0xfe039ce3, 0x0002a823, 0x00010337, 0x0062a823, 0x04000e93,
            0x00050f13, 0x0005af83, 0x01f52023, 0x00c2a303, 0x00237393, 0xfe039ce3, 0x00450513, 0x00458593,
            0xfffe8e93, 0xfe0e90e3, 0x00210337, 0x0062a823, 0x00c2a303, 0x00137393, 0xfe039ce3, 0x0002a823,
            0x01437393, 0x00039863, 0xf81ff06f, 0x00000513, 0x0080006f, 0x00030513, 0x00008337, 0x08030313,
            0x0062a823, 0x00100073
        ];
        const stub = Buffer.alloc(stubWords.length * 4);
        stubWords.forEach((w, i) => stub.writeUInt32LE(w >>> 0, i * 4));
        const stubAddr = RAM_BASE + 0x6000;
        const bufAddr = RAM_BASE + 0x6200;
        let stubLoaded = false;

        for (const [address, data] of pages) {
            signal?.throwIfAborted();
            if ((await this.readMemory(address, FLASH_PAGE)).equals(data)) continue;
            if (!stubLoaded) {
                // Reset-and-halt the MCU so active firmware peripherals (BLE/ETH DMA, PFIC IRQs,
                // PLL/sleep clocks) are back at clean HSI reset state before running the SRAM stub.
                await this.writeDmi(DMCONTROL, 0x80000003);
                await waitFor(() => this.readDmi(DMSTATUS), status => Boolean(status & 0xc0000), "CH32V307 reset-halt");
                await this.writeDmi(DMCONTROL, 0x80000001);
                await this.writeDmi(DMCONTROL, 0x90000001);
                await this.writeDmi(DMCONTROL, 0x80000001);
                await waitFor(() => this.isHalted(), Boolean, "CH32V307 halted after reset");
                await this.writeDmi(DMCONTROL, 0x00000001);
                await this.writeMemory(stubAddr, stub);
                stubLoaded = true;
            }
            await this.writeMemory(bufAddr, data);
            await this.writeRegister(10, address);    // a0 = flash page
            await this.writeRegister(11, bufAddr);    // a1 = SRAM buffer
            await this.writeRegister(12, FLASH_PAGE); // a2 = 4096
            await this.resume(stubAddr);
            await waitFor(() => this.isHalted(), Boolean, "CH32V307 flash stub", 5000);
            const rc = await this.readRegister(10);
            if (rc !== 0) {
                throw new Error(`CH32V307 flash stub failed at 0x${address.toString(16)} (STATR=0x${rc.toString(16)})`);
            }
            if (!(await this.readMemory(address, FLASH_PAGE)).equals(data)) {
                throw new Error(`CH32V307 flash verification failed at 0x${address.toString(16)}`);
            }
        }
    }
}
