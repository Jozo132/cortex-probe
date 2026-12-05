#include "cortex_emu.h"

#include <stdint.h>
#include <stdio.h>

static int expect(cortex_emu_t *emu, uint32_t address, uint32_t expected, const char *name) {
    uint32_t actual = cortex_emu_read32(emu, address);
    if (actual == expected) return 0;
    fprintf(stderr, "%s: silicon %08x, emulator %08x\n", name, expected, actual);
    return 1;
}

int main(void) {
    cortex_emu_t *emu = cortex_emu_create();
    if (!emu) return 1;
    cortex_emu_configure(emu, CORTEX_EMU_CORE_M3, 0x08000000u, 65536, 0x20000000u, 20480, 8000000);
    if (cortex_emu_set_device(emu, CORTEX_EMU_DEVICE_STM32F103)) return 1;
    if (cortex_emu_load_device_profile(emu)) return 1;
    cortex_emu_load_flash(emu, 0, 0x20005000u);
    cortex_emu_load_flash(emu, 4, 0x08000009u);
    cortex_emu_load_flash(emu, 8, 0xe7fee7feu);
    cortex_emu_reset(emu);
    cortex_emu_set_adc_value(emu, 1501);
    cortex_emu_write32(emu, 0x4001240cu, 7u << 21);
    cortex_emu_write32(emu, 0x40012434u, 17);
    cortex_emu_write32(emu, 0x40012408u, 0x008e0000u);
    cortex_emu_write32(emu, 0x40012408u, 0x008e0001u);
    cortex_emu_write32(emu, 0x40012408u, 0x008e0009u);
    cortex_emu_write32(emu, 0x40012408u, 0x008e0005u);
    int failures = expect(emu, 0x40012408u, 0x008e0001u, "calibration complete");
    failures += expect(emu, 0x40012400u, 0, "before trigger");
    cortex_emu_write32(emu, 0x40012408u, 0x00de0001u);
    failures += expect(emu, 0x40012400u, 0x12u, "conversion status");
    failures += expect(emu, 0x4001244cu, 1501, "supplied ADC input");
    failures += expect(emu, 0x40012400u, 0x10u, "status after data read");
    cortex_emu_write32(emu, 0x40012400u, 0);
    failures += expect(emu, 0x40012400u, 0, "status after software clear");
    cortex_emu_set_adc_channel_value(emu, 17, 1200);
    cortex_emu_set_adc_channel_value(emu, 3, 900);
    cortex_emu_write32(emu, 0x40012408u, 0x00de0001u);
    failures += expect(emu, 0x4001244cu, 1200, "internal channel selection");
    cortex_emu_write32(emu, 0x40012434u, 3);
    cortex_emu_write32(emu, 0x40012408u, 0x00de0001u);
    failures += expect(emu, 0x4001244cu, 900, "external channel selection");
    cortex_emu_destroy(emu);
    return failures ? 1 : 0;
}