#include "cortex_emu.h"

#include <assert.h>
#include <stdint.h>

static void check_timer(uint32_t base, int f103) {
    cortex_emu_t *emu = cortex_emu_create();
    assert(emu);
    cortex_emu_configure(emu, CORTEX_EMU_CORE_M3, 0x08000000u, 65536, 0x20000000u, 20480, 8000000);
    if (f103) assert(!cortex_emu_set_device(emu, CORTEX_EMU_DEVICE_STM32F103));
    cortex_emu_load_flash(emu, 0, 0x20005000u);
    cortex_emu_load_flash(emu, 4, 0x08000009u);
    cortex_emu_load_flash(emu, 8, 0xe7fee7feu);
    cortex_emu_reset(emu);
    assert(cortex_emu_read32(emu, base) == 0);
    assert(cortex_emu_read32(emu, base + 0x0cu) == 0);
    assert(cortex_emu_read32(emu, base + 0x20u) == 0);
    cortex_emu_write32(emu, base + 0x28u, 7);
    cortex_emu_write32(emu, base + 0x2cu, 0xffffu);
    cortex_emu_write32(emu, base + 0x14u, 1);
    cortex_emu_write32(emu, base + 0x10u, 0);
    cortex_emu_write32(emu, base + 0x24u, 0);
    cortex_emu_write32(emu, base, 1);
    for (uint32_t cycles = 0; cycles < 530000;) {
        uint32_t elapsed = cortex_emu_step(emu);
        assert(elapsed && !cortex_emu_get_fault_count(emu) && !cortex_emu_is_lockup(emu));
        cycles += elapsed;
    }
    assert(cortex_emu_read32(emu, base + 0x10u) == 0x1fu);
    cortex_emu_write32(emu, base, 0);
    uint32_t stopped = cortex_emu_read32(emu, base + 0x24u);
    assert(stopped != 0);
    for (unsigned step = 0; step < 100; ++step) assert(cortex_emu_step(emu));
    assert(cortex_emu_read32(emu, base + 0x24u) == stopped);
    cortex_emu_write32(emu, base + 0x10u, 0);
    assert(cortex_emu_read32(emu, base + 0x10u) == 0);
    cortex_emu_destroy(emu);
}

int main(void) {
    const uint32_t bases[] = {0x40000000u, 0x40000400u, 0x40000800u, 0x40012c00u};
    for (unsigned index = 0; index < sizeof(bases) / sizeof(bases[0]); ++index) {
        check_timer(bases[index], 0);
        check_timer(bases[index], 1);
    }
    return 0;
}