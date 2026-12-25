#include <stdint.h>
#define REG(a) (*(volatile uint32_t *)(a))
#define CAN(off) REG(0x40006400u + (off))
#define CYCLE REG(0xe0001004u)
#define OUT ((volatile uint32_t *)0x20003000u)
#define NOINLINE __attribute__((noinline, noclone))

void Reset_Handler(void);
__attribute__((section(".isr_vector"), used))
static const uintptr_t vectors[] = {0x20005000u, (uintptr_t)Reset_Handler};

static NOINLINE uint32_t wait_status(unsigned offset, unsigned bit, unsigned expected) {
    for (unsigned i = 0; i < 2048; ++i) {
        uint32_t value = CAN(offset);
        if ((value & bit) == expected) return value;
    }
    return 0xffffffffu;
}

static NOINLINE void frame(unsigned mailbox, uint32_t id, unsigned fifo, volatile uint32_t *out) {
    unsigned tx = 0x180 + 16 * mailbox, rx = 0x1b0 + 16 * fifo;
    unsigned flag = 1u << (mailbox * 8);
    CAN(tx + 4) = 8;
    CAN(tx + 8) = 0x12345678 ^ id;
    CAN(tx + 12) = 0x76543210 ^ id;
    uint32_t start = CYCLE;
    CAN(tx) = id | 1;
    out[0] = wait_status(8, flag, flag);
    out[1] = CYCLE - start;
    out[2] = CAN(0x0c);
    out[3] = CAN(0x10);
    out[4] = REG(0xe000e200) & 0x380000;
    if (CAN(12 + fifo * 4) & 3) {
        out[5] = CAN(rx);
        out[6] = CAN(rx + 4);
        out[7] = CAN(rx + 8);
        out[8] = CAN(rx + 12);
        CAN(12 + fifo * 4) = 0x20;
    }
    CAN(8) = flag;
    REG(0xe000e280) = 0x380000;
    out[9] = CAN(12 + fifo * 4);
}

void Reset_Handler(void) {
    REG(0xe000edfc) |= 1u << 24;
    REG(0xe0001000) |= 1;
    REG(0x4002101c) = 1u << 25;
    OUT[1] = CAN(0);
    OUT[2] = CAN(4);
    OUT[3] = CAN(8);
    CAN(0) = 1;
    OUT[4] = wait_status(4, 3, 1);
    CAN(0x1c) = 0xc0120001; /* Silent internal loopback, no GPIO routing. */
    if (OUT[4] == 0xffffffffu || CAN(0x1c) != 0xc0120001u) for (;;) {}
    CAN(0x14) = 0x13;
    CAN(0x200) = 1;
    CAN(0x20c) = 3;
    CAN(0x214) = 2;
    CAN(0x240) = 0x321u << 21;
    CAN(0x244) = 0xffe00004;
    CAN(0x248) = (0x1234567u << 3) | 4;
    CAN(0x24c) = 0xfffffffcu;
    CAN(0x21c) = 3;
    CAN(0x200) = 0;
    CAN(0) = 0;
    OUT[5] = CAN(4);
    frame(0, 0x321u << 21, 0, OUT + 8);
    OUT[48] = wait_status(4, 3, 0);
    frame(1, (0x1234567u << 3) | 4, 1, OUT + 18);
    frame(2, 0x322u << 21, 0, OUT + 28);
    frame(2, 0x321u << 21, 0, OUT + 38);
    /* Leave FIFO0 unread across four frames, then inspect overrun and release order. */
    for (unsigned i = 0; i < 4; ++i) {
        CAN(0x188) = 0x600 + i;
        CAN(0x180) = (0x321u << 21) | 1;
        OUT[49 + i] = wait_status(8, 1, 1);
        OUT[53 + i] = CAN(0x0c);
        OUT[64 + i] = wait_status(12, 3, i < 3 ? i + 1 : 3);
        CAN(8) = 1;
    }
    for (unsigned i = 0; i < 3; ++i) {
        OUT[57 + i] = CAN(0x1b8);
        CAN(0x0c) = 0x20;
        OUT[60 + i] = CAN(0x0c);
    }
    CAN(0x0c) = 0x18;
    OUT[63] = CAN(0x0c);
    CAN(0x14) = 0;
    CAN(0) = 1;
    OUT[6] = wait_status(4, 3, 1);
    REG(0x40021010) = 1u << 25;
    REG(0x40021010) = 0;
    OUT[7] = CAN(0);
    OUT[0] = 0xf103a203;
    for (;;) {}
}
