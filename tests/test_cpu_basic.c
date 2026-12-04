#include "cortex_emu.h"

#include <assert.h>
#include <stdint.h>
#include <stdio.h>

int main(int argc, char **argv) {
    assert(argc == 2);
    FILE *image = fopen(argv[1], "rb");
    assert(image);
    cortex_emu_t *emu = cortex_emu_create();
    assert(emu);
    cortex_emu_configure(emu, CORTEX_EMU_CORE_M3, 0x08000000u, 65536, 0x20000000u, 20480, 8000000);
    cortex_emu_load_flash(emu, 0, 0x20005000u);
    cortex_emu_load_flash(emu, 4, 0x20000101u);
    cortex_emu_reset(emu);
    int byte;
    uint32_t offset = 0;
    while ((byte = fgetc(image)) != EOF) {
        assert(offset < 256);
        cortex_emu_write8(emu, 0x20000100u + offset++, (uint32_t)byte);
    }
    assert(!ferror(image) && fclose(image) == 0);
    cortex_emu_set_reg(emu, CORTEX_EMU_REG_PRIMASK, 1);
    for (unsigned step = 0; step < 1000 && cortex_emu_read32(emu, 0x20000200u) != 0x43505531u; ++step) {
        assert(cortex_emu_step(emu) != 0);
        assert(!cortex_emu_get_fault_count(emu) && !cortex_emu_is_lockup(emu));
    }
    assert(cortex_emu_read32(emu, 0x20000200u) == 0x43505531u);
    static const uint32_t physical[] = {
        0x43505531u, 0x00000000u, 0x60000000u, 0x80000000u, 0x90000000u,
        0x40000000u, 0x30000000u, 0x00000000u, 0x80000001u, 0x000000ffu,
        0x000080ffu, 0xffffffffu, 0xffff80ffu, 0x00000001u, 0x00000000u
    };
    unsigned mismatches = 0;
    for (unsigned index = 0; index < sizeof(physical) / sizeof(physical[0]); ++index) {
        uint32_t actual = cortex_emu_read32(emu, 0x20000200u + 4 * index);
        if (actual != physical[index]) {
            fprintf(stderr, "word %u: silicon %08x, emulator %08x\n", index, physical[index], actual);
            ++mismatches;
        }
    }
    cortex_emu_destroy(emu);
    return mismatches ? 1 : 0;
}