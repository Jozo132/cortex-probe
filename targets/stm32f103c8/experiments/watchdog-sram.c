#include <stdint.h>
#define REG(a) (*(volatile uint32_t *)(a))
#define CYCLE REG(0xe0001004u)
#define OUT ((volatile uint32_t *)0x20003000u)
#define WWDG 0x40002c00u
#define IWDG 0x40003000u
#define CSR REG(0x40021024u)

void Reset_Handler(void);
__attribute__((section(".isr_vector"), used))
static const uintptr_t vectors[] = {0x20005000u, (uintptr_t)Reset_Handler};

__attribute__((noinline)) static void window_watchdog(unsigned mode) {
    REG(0x4002101c) = 1u << 11;
    OUT[2] = REG(WWDG);
    OUT[3] = REG(WWDG + 4);
    REG(WWDG + 4) = mode == 2 ? 0x50 : 0x27f;
    uint32_t start = CYCLE;
    REG(WWDG) = mode == 2 ? 0xff : 0xc3;
    OUT[4] = REG(WWDG);
    if (mode == 2) {
        OUT[0] = 0xeeee0002;
        REG(WWDG) = 0xff; /* Deliberately too early. */
        return;
    }
    for (unsigned i = 0; i < 8192; ++i) {
        if (REG(WWDG + 8) & 1) {
            OUT[5] = CYCLE - start;
            OUT[6] = REG(WWDG);
            OUT[7] = REG(0xe000e200) & 1;
            REG(WWDG + 8) = 0;
            OUT[8] = REG(WWDG + 8);
            OUT[0] = 0xeeee0001;
            return;
        }
    }
}

__attribute__((noinline)) static void independent_watchdog(void) {
    REG(IWDG) = 0xcccc;
    REG(IWDG) = 0x5555;
    REG(IWDG + 4) = 1;
    REG(IWDG + 8) = 31;
    for (unsigned i = 0; i < 8192; ++i) {
        if (!(REG(IWDG + 12) & 3)) {
            uint32_t start = CYCLE;
            REG(IWDG) = 0xaaaa;
            OUT[2] = REG(IWDG + 4);
            OUT[3] = REG(IWDG + 8);
            OUT[4] = CSR & 3;
            OUT[0] = 0xeeee0003;
            /* Last SRAM publication before expiry bounds elapsed time from below. */
            for (unsigned j = 0; j < 20000; ++j) OUT[5] = CYCLE - start;
            return;
        }
    }
}

void Reset_Handler(void) {
    REG(0xe000edfc) |= 1u << 24;
    REG(0xe0001000) |= 1;
    CSR = 1u << 24;
    unsigned mode = OUT[1];
    if (mode == 1 || mode == 2) window_watchdog(mode);
    if (mode == 3) independent_watchdog();
    for (;;) {}
}
