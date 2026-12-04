#include "cortex_emu.h"

#include <assert.h>
#include <stdint.h>

int main(void) {
    cortex_emu_t *emu = cortex_emu_create();
    assert(emu);
    cortex_emu_configure(emu, CORTEX_EMU_CORE_M3, 0x08000000u, 65536, 0x20000000u, 20480, 8000000);
    cortex_emu_load_flash(emu, 0, 0x20005000u);
    cortex_emu_load_flash(emu, 4, 0x08000009u);
    cortex_emu_load_flash(emu, 8, 0xe7fee7feu);
    cortex_emu_reset(emu);
    assert(cortex_emu_read32(emu, 0x40000000u) == 0);
    assert(cortex_emu_read32(emu, 0x4000000cu) == 0);
    assert(cortex_emu_read32(emu, 0x40000020u) == 0);
    cortex_emu_write32(emu, 0x40000028u, 7);
    cortex_emu_write32(emu, 0x4000002cu, 0xffffu);
    cortex_emu_write32(emu, 0x40000014u, 1);
    cortex_emu_write32(emu, 0x40000010u, 0);
    cortex_emu_write32(emu, 0x40000024u, 0);
    cortex_emu_write32(emu, 0x40000000u, 1);
    for (uint32_t cycles = 0; cycles < 530000;) {
        uint32_t elapsed = cortex_emu_step(emu);
        assert(elapsed && !cortex_emu_get_fault_count(emu) && !cortex_emu_is_lockup(emu));
        cycles += elapsed;
    }
    assert(cortex_emu_read32(emu, 0x40000010u) == 0x1fu);
    cortex_emu_write32(emu, 0x40000000u, 0);
    uint32_t stopped = cortex_emu_read32(emu, 0x40000024u);
    for (unsigned step = 0; step < 100; ++step) assert(cortex_emu_step(emu));
    assert(cortex_emu_read32(emu, 0x40000024u) == stopped);
    cortex_emu_write32(emu, 0x40000010u, 0);
    assert(cortex_emu_read32(emu, 0x40000010u) == 0);
    cortex_emu_destroy(emu);
    return 0;
}