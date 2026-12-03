#include "cortex_emu.h"

#include <assert.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

enum { SRAM = 0x20000000u, GPIOA = 0x40010800u, GPIOB = 0x40010c00u };

static void run_until(cortex_emu_t *emu, uint32_t address, uint32_t expected) {
    for (unsigned step = 0; step < 10000; ++step) {
        if (cortex_emu_read32(emu, address) == expected) return;
        assert(cortex_emu_step(emu) != 0);
        assert(!cortex_emu_get_fault_count(emu) && !cortex_emu_is_lockup(emu));
    }
    assert(!"Observer mailbox timed out");
}

static void sample(cortex_emu_t *emu, uint32_t request, uint32_t port_a, uint32_t port_b) {
    cortex_emu_set_gpio_input(emu, 0, port_a);
    cortex_emu_set_gpio_input(emu, 1, port_b);
    cortex_emu_write32(emu, SRAM + 8, request);
    run_until(emu, SRAM + 12, request);
    assert(cortex_emu_read32(emu, SRAM + 16) == port_a);
    assert(cortex_emu_read32(emu, SRAM + 20) == port_b);
}

int main(int argc, char **argv) {
    assert(argc == 2);
    FILE *image = fopen(argv[1], "rb");
    assert(image);
    cortex_emu_t *emu = cortex_emu_create();
    assert(emu);
    cortex_emu_configure(emu, CORTEX_EMU_CORE_M3, 0x08000000u, 65536, SRAM, 20480, 8000000);
    unsigned char bytes[4];
    uint32_t offset = 0;
    size_t count;
    while ((count = fread(bytes, 1, sizeof(bytes), image)) != 0) {
        assert(offset < 65536 && count == sizeof(bytes));
        uint32_t word = (uint32_t)bytes[0] | ((uint32_t)bytes[1] << 8) | ((uint32_t)bytes[2] << 16) | ((uint32_t)bytes[3] << 24);
        cortex_emu_load_flash(emu, offset, word);
        offset += 4;
    }
    assert(!ferror(image) && fclose(image) == 0);
    cortex_emu_reset(emu);
    cortex_emu_write32(emu, GPIOA + 4, UINT32_C(0x87654321));
    cortex_emu_write32(emu, GPIOB, UINT32_C(0x12345678));
    cortex_emu_write32(emu, GPIOB + 4, UINT32_C(0x87654321));
    run_until(emu, SRAM, UINT32_C(0x4350504f));
    assert(cortex_emu_read32(emu, SRAM + 4) == 1);
    assert(cortex_emu_read32(emu, GPIOA) == UINT32_C(0x44444444));
    assert(cortex_emu_read32(emu, GPIOA + 4) == UINT32_C(0x87654444));
    assert(cortex_emu_read32(emu, GPIOB) == UINT32_C(0x44345674));
    assert(cortex_emu_read32(emu, GPIOB + 4) == UINT32_C(0x87654344));
    uint32_t request = 1;
    sample(emu, request++, 0, 0);
    for (unsigned pin = 0; pin <= 10; ++pin) sample(emu, request++, UINT32_C(1) << pin, 0);
    for (unsigned pin = 6; pin <= 9; ++pin) sample(emu, request++, 0, UINT32_C(1) << pin);
    sample(emu, request++, 0, 1);
    sample(emu, request++, 0x7ff, 0x3c1);
    cortex_emu_set_gpio_input(emu, 0, 0);
    cortex_emu_set_gpio_input(emu, 1, 0);
    for (unsigned step = 0; step < 100; ++step) assert(cortex_emu_step(emu) != 0);
    assert(cortex_emu_read32(emu, SRAM + 16) == 0x7ff && cortex_emu_read32(emu, SRAM + 20) == 0x3c1);
    sample(emu, request, 0, 0);
    cortex_emu_destroy(emu);
    puts("Synthetic observer test passed");
    return 0;
}