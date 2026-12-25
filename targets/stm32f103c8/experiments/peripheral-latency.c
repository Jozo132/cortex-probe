#include <stdint.h>

#define REG(a) (*(volatile uint32_t *)(a))
#define CYCLE REG(0xe0001004u)
#define SPI 0x40003800u
#define ADC 0x40012800u
#define DMA 0x40020000u
#define OUT ((volatile uint32_t *)0x20003000u)
#ifdef HELD_OUT
#define SPI_CONTROL 0xbc6u /* mode 2, LSB first */
#define SAMPLE_MASK 7u
#else
#define SPI_CONTROL 0xb44u /* mode 0, MSB first */
#define SAMPLE_MASK 0u
#endif
#define NOINLINE __attribute__((noinline, noclone))

void Reset_Handler(void);
__attribute__((section(".isr_vector"), used))
static const uintptr_t vectors[] = {0x20005000u, (uintptr_t)Reset_Handler};

static NOINLINE uint32_t status(uint32_t address) { return REG(address); }

/* Reuse the same polling loop for fixed-count baselines and completion. */
static NOINLINE void observe(uint32_t address, uint32_t mask, uint32_t limit, volatile uint32_t *out) {
    uint32_t count = 0, value;
    do {
        value = status(address);
        ++count;
    } while (!(value & mask) && count < limit);
    out[0] = CYCLE;
    out[1] = count;
    out[2] = value;
}

static NOINLINE void convert(unsigned sample, volatile uint32_t *out) {
    REG(ADC + 16) = sample;
    REG(ADC) = 0;
    uint32_t start = CYCLE;
    REG(ADC + 8) = 0x5e0001;
    observe(ADC, 2, 256, out);
    out[0] -= start;
    (void)REG(ADC + 0x4c);
}

static NOINLINE void transfer(unsigned index, volatile uint32_t *out) {
    REG(DMA + 4) = 0xff000;
    REG(DMA + 0x48) = 1;
    REG(DMA + 0x4c) = SPI + 12;
    REG(DMA + 0x50) = (uintptr_t)&OUT[120];
    REG(DMA + 0x5c) = 1;
    REG(DMA + 0x60) = SPI + 12;
    REG(DMA + 0x64) = (uintptr_t)&OUT[121];
    REG(DMA + 0x44) = 0x501;
    REG(DMA + 0x58) = 0x511;
    REG(SPI) = SPI_CONTROL | (index << 3);
    uint32_t start = CYCLE;
    REG(SPI + 4) = 3;
    observe(DMA, 0x2000, 256, out);
    out[0] -= start;
    REG(SPI + 4) = 0;
    REG(SPI) = 0;
    REG(DMA + 0x44) = 0;
    REG(DMA + 0x58) = 0;
}

void Reset_Handler(void) {
    REG(0xe000edfc) |= 1u << 24;
    REG(0xe0001000) |= 1;
    REG(0x40021014) |= 1;
    REG(0x4002101c) = 1u << 14;
    REG(0x40021018) = (1u << 10) | 4u;
    REG(0x40010800) &= ~15u;
    OUT[1] = REG(0x40021004);
    OUT[121] = 0xb496;
    for (unsigned i = 0; i < 4; ++i) {
        volatile uint32_t *out = OUT + 4 + 3*i;
        uint32_t start = CYCLE;
        observe(i < 2 ? ADC : DMA, 0, i & 1 ? 40 : 8, out);
        out[0] -= start;
    }
    REG(ADC + 8) = 0x1e0001;
    for (unsigned i = 0; i < 80; ++i) __asm volatile("nop");
    REG(ADC + 8) = 0x1e0009;
    for (unsigned i = 0; i < 512 && (REG(ADC + 8) & 8); ++i) {}
    REG(ADC + 8) = 0x1e0005;
    for (unsigned i = 0; i < 512 && (REG(ADC + 8) & 4); ++i) {}
    for (unsigned i = 0; i < 8; ++i) convert(i ^ SAMPLE_MASK, OUT + 16 + 3*i);
    REG(ADC + 8) = 0;
    for (unsigned i = 0; i < 6; ++i) transfer(i, OUT + 40 + 3*i);
    OUT[0] = 0xf103a203;
    for (;;) {}
}
