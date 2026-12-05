const stm32c011RegisterMap = Object.freeze({
    rcc: Object.freeze({ apb1Enable: 0x4002103c }),
    tim3: Object.freeze({
        base: 0x40000400,
        cr1: 0x00,
        sr: 0x10,
        egr: 0x14,
        cnt: 0x24,
        psc: 0x28,
        arr: 0x2c,
    }),
});

export const stm32c011 = Object.freeze({
    id: "stm32c011",
    capabilities: Object.freeze(["tim3-start-stop", "sram-mailbox"]),
    memory: Object.freeze({
        core: 1,
        flashBase: 0x08000000,
        flashSize: 32768,
        sramBase: 0x20000000,
        sramSize: 6144,
        clockHz: 12000000,
    }),
    registerMap: stm32c011RegisterMap,
    configure(emu, handle) {
        const { core, flashBase, flashSize, sramBase, sramSize, clockHz } = this.memory;
        emu.cortex_emu_configure(handle, core, flashBase, flashSize, sramBase, sramSize, clockHz);
        return emu.cortex_emu_set_device(handle, 2) === 0;
    },
    applyStimulus() {},
    mailbox: 0x20000000,
});

export { stm32c011RegisterMap };