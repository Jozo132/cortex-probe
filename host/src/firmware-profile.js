export const stm32f103c8 = {
    id: "stm32f103c8",
    capabilities: ["adc1-internal-channel-input", "sram-mailbox", "tim2-start-stop", "dma-memory-to-memory"],
    memory: { core: 2, flashBase: 0x08000000, flashSize: 65536, sramBase: 0x20000000, sramSize: 20480, clockHz: 8000000 },
    configure(emu, handle) {
        const { core, flashBase, flashSize, sramBase, sramSize, clockHz } = this.memory;
        emu.cortex_emu_configure(handle, core, flashBase, flashSize, sramBase, sramSize, clockHz);
        return emu.cortex_emu_set_device(handle, 4) === 0 && emu.cortex_emu_load_device_profile(handle) === 0;
    },
    applyStimulus(emu, handle, { temperature, reference }) {
        if (temperature !== undefined) emu.cortex_emu_set_adc_channel_value(handle, 16, temperature);
        if (reference !== undefined) emu.cortex_emu_set_adc_channel_value(handle, 17, reference);
    },
    mailbox: 0x20000000,
};