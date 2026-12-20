import { FLASH_BASE, FLASH_PAGE, inRange, programFlash, waitFor } from "./flash.js";

const DATA = 0x04;
const CONTROL = 0x10;
const STATUS = 0x11;
const ABSTRACT = 0x16;
const COMMAND = 0x17;
const AUTO = 0x18;
const PROGRAM = 0x20;
const DCSR = 0x7b0;
const DPC = 0x7b1;
const STEP = 4;
const FLASH_SIZE = 16384;
const RAM_BASE = 0x20000000;
const RAM_SIZE = 2048;
const abi = "zero ra sp gp tp t0 t1 t2 fp s1 a0 a1 a2 a3 a4 a5".split(" ");
const registers = [...Array.from({ length: 32 }, (_, index) => ({
    name: abi[index] ?? `x${index}`, size: 32, available: index < 16,
    ...(index === 2 ? { type: "data_ptr" } : {})
})), { name: "pc", size: 32, type: "code_ptr" }];

export class Ch32v003Debug {
    id = "ch32v003";
    architecture = "riscv:rv32";
    feature = "org.gnu.gdb.riscv.cpu";
    registers = registers;
    flash = { type: "flash", start: FLASH_BASE, length: FLASH_SIZE, blockSize: FLASH_PAGE };
    memoryMap = [
        { ...this.flash, start: 0, physicalStart: FLASH_BASE },
        this.flash,
        { type: "ram", start: RAM_BASE, length: RAM_SIZE }
    ];

    constructor(probe, part) {
        this.probe = probe;
        this.part = part;
    }

    static async open(probe) {
        await probe.swio.begin({ watchdogMs: 30000 });
        try {
            const part = await probe.swio.read(0x7f);
            if (part >>> 20 !== 3) throw new Error(`Unsupported WCH SWIO part 0x${part.toString(16)}`);
            return new Ch32v003Debug(probe, part);
        } catch (error) {
            await probe.safety.release();
            throw error;
        }
    }

    async close() { await this.probe.safety.release(); }
    #lastKeepalive = performance.now();

    async keepalive() {
        if (performance.now() - this.#lastKeepalive < 5000) return;
        await this.probe.safety.keepalive();
        this.#lastKeepalive = performance.now();
    }

    async readDmi(address) {
        await this.keepalive();
        return this.probe.swio.read(address);
    }

    async writeDmi(address, value) {
        await this.keepalive();
        await this.probe.swio.write(address, value >>> 0);
    }
    async isHalted() { return Boolean((await this.readDmi(STATUS)) & 0x200); }

    async halt() {
        await this.writeDmi(CONTROL, 0x80000001);
        await waitFor(() => this.isHalted(), Boolean, "CH32V003 halt");
        await this.writeDmi(CONTROL, 1);
        await this.writeDmi(AUTO, 0);
        await this.writeDmi(ABSTRACT, 0x700);
    }

    async #command(command) {
        await this.writeDmi(COMMAND, command);
        const status = await waitFor(() => this.readDmi(ABSTRACT), value => !(value & 0x1000), "Abstract command");
        if (status & 0x700) {
            await this.writeDmi(ABSTRACT, 0x700);
            throw new Error(`CH32V003 abstract command failed (cmderr=${(status >> 8) & 7})`);
        }
    }

    async #readRegister(register) {
        await this.#command(0x00220000 | register);
        return this.readDmi(DATA);
    }

    async #writeRegister(register, value) {
        await this.writeDmi(DATA, value);
        await this.#command(0x00230000 | register);
    }

    async readRegister(index) {
        if (!registers[index]?.available && index !== 32) return null;
        return this.#readRegister(index === 32 ? DPC : 0x1000 | index);
    }

    async writeRegister(index, value) {
        if (index === 0 && value === 0) return;
        if ((!registers[index]?.available && index !== 32) || index === 0) throw new RangeError("Unavailable CH32V003 register");
        await this.#writeRegister(index === 32 ? DPC : 0x1000 | index, value);
    }

    async #run(step, address) {
        if (address !== undefined) await this.#writeRegister(DPC, address);
        const dcsr = await this.#readRegister(DCSR);
        await this.#writeRegister(DCSR, step ? dcsr | STEP : dcsr & ~STEP);
        await this.writeDmi(CONTROL, 0x40000001);
    }

    async resume(address) {
        await this.#run(false, address);
        await waitFor(() => this.readDmi(STATUS), status => status & 0x400, "CH32V003 resume");
        await this.writeDmi(CONTROL, 1);
    }

    async step(address) {
        await this.#run(true, address);
        await waitFor(() => this.isHalted(), Boolean, "CH32V003 single step");
        await this.writeDmi(CONTROL, 1);
        const dcsr = await this.#readRegister(DCSR);
        await this.#writeRegister(DCSR, dcsr & ~STEP);
        if (((dcsr >> 6) & 7) !== 4) throw new Error(`CH32V003 stopped without completing a single step (DCSR=0x${dcsr.toString(16)})`);
    }

    async reset() {
        await this.writeDmi(CONTROL, 3);
        await this.writeDmi(CONTROL, 1);
        await waitFor(() => this.readDmi(STATUS), status => status & 0x400, "CH32V003 running after reset");
    }

    // One load or store followed by C.EBREAK. Preserve the two scratch registers.
    async #withMemory(instruction, operation) {
        const addressReg = await this.#readRegister(0x1008);
        const valueReg = await this.#readRegister(0x1009);
        try {
            await this.writeDmi(PROGRAM, instruction);
            await this.writeDmi(PROGRAM + 1, 0x00019002);
            return await operation();
        } finally {
            try { await this.#writeRegister(0x1008, addressReg); }
            finally { await this.#writeRegister(0x1009, valueReg); }
        }
    }

    async readMemory(address, length) {
        if (!inRange(address, length, 0, 0x100000000)) throw new RangeError("Invalid CH32V003 memory read");
        if (!length) return Buffer.alloc(0);
        // MMIO reads use their requested aligned width to avoid adjacent side effects.
        const ordinary = this.memoryMap.some(region => inRange(address, length, region.start, region.length));
        if (!ordinary && (length > 4 || ![1, 2, 4].includes(length) || address % length)) {
            throw new RangeError("Use an aligned byte, halfword or word MMIO read");
        }
        const start = ordinary ? address - address % 4 : address;
        const end = ordinary ? Math.ceil((address + length) / 4) * 4 : address + length;
        const width = ordinary ? 4 : length;
        const instruction = { 1: 0x00044483, 2: 0x00045483, 4: 0x00042483 }[width]; // lbu/lhu/lw x9,0(x8)
        return this.#withMemory(instruction, async () => {
            const data = Buffer.alloc(end - start);
            for (let current = start; current < end; current += width) {
                await this.#writeRegister(0x1008, current);
                await this.#command(0x00240000);
                data.writeUIntLE((await this.#readRegister(0x1009)) % 2 ** (width * 8), current - start, width);
            }
            return data.subarray(address - start, address - start + length);
        });
    }

    async writeMemory(address, data) {
        if (!inRange(address, data.length, RAM_BASE, RAM_SIZE)) throw new RangeError("Debug writes are limited to CH32V003 SRAM");
        if (!data.length) return;
        for (let offset = 0; offset < data.length;) {
            const current = address + offset;
            const width = current % 4 === 0 && data.length - offset >= 4 ? 4 : current % 2 === 0 && data.length - offset >= 2 ? 2 : 1;
            await this.#writeMemory(current, data.readUIntLE(offset, width), width);
            offset += width;
        }
    }

    async #writeMemory(address, value, width) {
        const instruction = { 1: 0x00940023, 2: 0x00941023, 4: 0x00942023 }[width]; // sb/sh/sw x9,0(x8)
        await this.#withMemory(instruction, async () => {
            await this.#writeRegister(0x1008, address);
            await this.#writeRegister(0x1009, value);
            await this.#command(0x00240000);
        });
    }

    async program(pages, { signal } = {}) {
        await programFlash({
            read32: async address => (await this.readMemory(address, 4)).readUInt32LE(),
            readMemory: (address, length) => this.readMemory(address, length),
            write32: (address, value) => this.#writeMemory(address, value, 4),
            write16: (address, value) => this.#writeMemory(address, value, 2)
        }, pages, { flashSize: FLASH_SIZE, signal, checkPower: async () => {
            if (!await this.isHalted()) throw new Error("Halt the CH32V003 before programming flash");
            const control = (await this.readMemory(0x40021000, 4)).readUInt32LE();
            if (!(control & 2)) throw new Error("CH32V003 HSI must be ready for flash programming");
        } });
    }
}
