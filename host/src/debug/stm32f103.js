import { SwdMemory } from "../swd.js";
import { FLASH_BASE, FLASH_PAGE, inRange, programFlash, waitFor } from "./flash.js";

const DHCSR = 0xe000edf0, DCRSR = 0xe000edf4, DCRDR = 0xe000edf8;
const FP_CTRL = 0xe0002000, FP_COMP0 = 0xe0002008;
const KEY = 0xa05f0000, DEBUG = 1, HALT = 2, STEP = 4;
const RAM = 0x20000000;
const registers = [...Array.from({ length: 13 }, (_, index) => ({ name: `r${index}`, size: 32 })),
    { name: "sp", size: 32, type: "data_ptr" }, { name: "lr", size: 32 }, { name: "pc", size: 32, type: "code_ptr" },
    { name: "xpsr", size: 32, number: 25 }];

export class Stm32f103Debug {
    architecture = "arm";
    feature = "org.gnu.gdb.arm.m-profile";
    registers = registers;

    constructor(memory, flashSize, part, options = {}) {
        this.memory = memory;
        this.part = part;
        this.id = options.id ?? "stm32f103-medium-density";
        this.ramSize = options.ramSize ?? 20480;
        this.maxBreakpoints = options.maxBreakpoints ?? 6;
        this.flashBlockSize = options.flashBlockSize ?? FLASH_PAGE;
        this.flashProgrammable = options.flashProgrammable ?? true;
        this.breakpoints = new Map();
        this.flash = { type: "flash", start: FLASH_BASE, length: flashSize, blockSize: this.flashBlockSize };
        this.memoryMap = [this.flash, { type: "ram", start: RAM, length: this.ramSize }];
    }

    static async open(probe) {
        const memory = new SwdMemory(probe);
        await memory.open();
        try {
            const cpu = await memory.read32(0xe000ed00);
            const partNo = (cpu >> 4) & 0xfff;
            const fpCtrl = await memory.read32(FP_CTRL);
            const numCode = ((fpCtrl >> 4) & 0xf) | (((fpCtrl >> 12) & 0x7) << 4);
            if (partNo === 0xc23) {
                const part = await memory.read32(0xe0042000);
                if ((part & 0xfff) !== 0x410) {
                    throw new Error(`Unsupported Arm SWD target (CPUID=0x${cpu.toString(16)}, DBGMCU_IDCODE=0x${part.toString(16)})`);
                }
                const flashKiB = (await memory.read32(0x1ffff7e0)) & 0xffff;
                if (![64, 128].includes(flashKiB)) throw new Error(`Unexpected STM32F103 flash size ${flashKiB} KiB`);
                return new Stm32f103Debug(memory, flashKiB * 1024, part, {
                    id: "stm32f103-medium-density",
                    ramSize: 20480,
                    maxBreakpoints: numCode || 6,
                });
            }
            if (partNo === 0xc60) {
                const part = await memory.read32(0x40015800);
                if ((part & 0xfff) !== 0x443) {
                    throw new Error(`Unsupported Cortex-M0+ SWD target (CPUID=0x${cpu.toString(16)}, DBGMCU_IDCODE=0x${part.toString(16)})`);
                }
                const flashKiB = (await memory.read32(0x1fff75a0)) & 0xffff;
                const flashSize = [16, 32].includes(flashKiB) ? flashKiB * 1024 : 32768;
                return new Stm32f103Debug(memory, flashSize, part, {
                    id: "stm32c011",
                    ramSize: 6144,
                    flashBlockSize: 2048,
                    flashProgrammable: false,
                    maxBreakpoints: numCode || 4,
                });
            }
            throw new Error(`Unsupported Arm SWD target (CPUID=0x${cpu.toString(16)})`);
        } catch (error) {
            await memory.close();
            throw error;
        }
    }

    async close() {
        try { await this.clearBreakpoints(); } catch {}
        await this.memory.close();
    }
    async keepalive() { await this.memory.probe.safety.keepalive(); }
    async #control(flags) { await this.memory.write32(DHCSR, (KEY | flags) >>> 0); }
    async isHalted() { return Boolean((await this.memory.read32(DHCSR)) & (1 << 17)); }

    async halt() {
        await this.#control(DEBUG | HALT);
        await waitFor(() => this.isHalted(), Boolean, "Cortex-M halt");
    }

    async #regReady() {
        await waitFor(() => this.memory.read32(DHCSR), value => value & (1 << 16), "Cortex-M register transfer");
    }

    async readRegister(index) {
        if (!registers[index]) return null;
        await this.memory.write32(DCRSR, index);
        await this.#regReady();
        return this.memory.read32(DCRDR);
    }

    async writeRegister(index, value) {
        if (!registers[index]) throw new RangeError("Unavailable Cortex-M register");
        await this.memory.write32(DCRDR, value);
        await this.memory.write32(DCRSR, (1 << 16) | index);
        await this.#regReady();
    }

    async resume(address) {
        if (address !== undefined) await this.writeRegister(15, (address & 0xfffffffe) >>> 0);
        await this.#control(DEBUG);
    }

    async step(address) {
        if (address !== undefined) await this.writeRegister(15, (address & 0xfffffffe) >>> 0);
        await this.#control(DEBUG | STEP);
        await waitFor(() => this.isHalted(), Boolean, "Cortex-M single step");
        await this.#control(DEBUG | HALT);
    }

    async reset() {
        await this.#control(0);
        await this.memory.write32(0xe000ed0c, 0x05fa0004);
        await waitFor(() => this.isHalted(), halted => !halted, "Cortex-M running after reset");
    }

    async readMemory(address, length) {
        if (!inRange(address, length, 0, 0x100000000)) throw new RangeError("Invalid Cortex-M memory read");
        if (!length) return Buffer.alloc(0);
        const ordinary = this.memoryMap.some(region => inRange(address, length, region.start, region.length)) ||
            inRange(address, length, 0, this.flash.length);
        if (!ordinary && (length !== 4 || address % 4)) throw new RangeError("Use an aligned word for MMIO reads");
        const start = address - address % 4;
        const end = Math.ceil((address + length) / 4) * 4;
        return (await this.memory.readMemory(start, end - start)).subarray(address - start, address - start + length);
    }

    async writeMemory(address, data) {
        if (!inRange(address, data.length, RAM, this.ramSize)) throw new RangeError("Debug writes are limited to target SRAM");
        if (!data.length) return;
        const start = address - address % 4;
        const length = Math.ceil((address + data.length - start) / 4) * 4;
        const words = await this.memory.readMemory(start, length);
        data.copy(words, address - start);
        await this.memory.write32Block(start, words);
    }

    async setBreakpoint(address) {
        const addr = (address & 0xfffffffe) >>> 0;
        if (addr >= 0x20000000) throw new RangeError("Cortex-M hardware breakpoints require a code-region address (< 0x20000000)");
        if (this.breakpoints.has(addr)) return;
        const used = new Set(this.breakpoints.values());
        let slot = -1;
        for (let i = 0; i < this.maxBreakpoints; i++) {
            if (!used.has(i)) { slot = i; break; }
        }
        if (slot < 0) throw new RangeError(`All ${this.maxBreakpoints} hardware breakpoint slots are in use`);
        const replace = (addr & 2) ? (2 << 30) : (1 << 30);
        const comp = (replace | (addr & 0x1ffffffc) | 1) >>> 0;
        await this.memory.write32(FP_CTRL, 0x3);
        await this.memory.write32(FP_COMP0 + slot * 4, comp);
        this.breakpoints.set(addr, slot);
    }

    async removeBreakpoint(address) {
        const addr = (address & 0xfffffffe) >>> 0;
        const slot = this.breakpoints.get(addr);
        if (slot === undefined) return;
        await this.memory.write32(FP_COMP0 + slot * 4, 0);
        this.breakpoints.delete(addr);
        if (this.breakpoints.size === 0) await this.memory.write32(FP_CTRL, 0x2);
    }

    async clearBreakpoints() {
        for (const slot of this.breakpoints.values()) {
            await this.memory.write32(FP_COMP0 + slot * 4, 0);
        }
        this.breakpoints.clear();
        await this.memory.write32(FP_CTRL, 0x2);
    }

    async program(pages, { signal } = {}) {
        if (!this.flashProgrammable) throw new Error(`Flash programming is not implemented for ${this.id}`);
        await programFlash(this.memory, pages, { flashSize: this.flash.length, signal, checkPower: async () => {
            if (!await this.isHalted()) throw new Error("Halt the STM32F103 before programming flash");
            if (!((await this.memory.read32(0x40021000)) & 2)) throw new Error("STM32F103 HSI must be ready for flash programming");
        } });
    }
}
