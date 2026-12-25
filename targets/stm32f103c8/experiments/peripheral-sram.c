#include <stdint.h>

#define REG(a) (*(volatile uint32_t *)(a))
#define CYCLE REG(0xe0001004u)
#define SPI 0x40003800u
#define ADC 0x40012800u
#define FLASH 0x40022000u
#define PAGE 0x0800fc00u
#define OUTPUT ((volatile uint32_t *)0x20003000u)
#define NOINLINE __attribute__((noinline, noclone))

void Reset_Handler(void);
__attribute__((section(".isr_vector"), used))
static const uintptr_t vectors[] = {0x20005000u, (uintptr_t)Reset_Handler};

/* Fixed work per poll. The host checks both the finite poll limit and the result. */
static NOINLINE uint32_t status(uint32_t address) { return REG(address); }

static inline __attribute__((always_inline)) uint32_t wait_flag(uint32_t address, uint32_t mask, uint32_t expected, uint32_t polls) {
    do {
        uint32_t value = status(address);
        if ((value & mask) == expected) return value;
    } while (--polls);
    return 0xffffffffu;
}

static NOINLINE void spi_frame(uint32_t mode, volatile uint32_t *out) {
    REG(SPI) = 0;
    REG(SPI) = 0x35cu | (mode & 3u) | ((mode & 4u) << 5) | ((mode & 8u) << 8);
    uint32_t start = CYCLE;
    REG(SPI + 12) = 0xb496;
    out[0] = wait_flag(SPI + 8, 0x83, 3, 128);
    out[1] = CYCLE - start;
    out[2] = REG(SPI + 12);
    out[3] = REG(SPI + 8);
}

static NOINLINE void adc_sample(uint32_t sample, volatile uint32_t *out) {
    REG(ADC + 16) = sample;
    REG(ADC) = 0;
    uint32_t start = CYCLE;
    REG(ADC + 8) = 0x5e0001;
    out[0] = wait_flag(ADC, 2, 2, 128);
    out[1] = CYCLE - start;
    out[2] = REG(ADC + 0x4c);
    out[3] = REG(ADC);
}

static NOINLINE void spi_dma(volatile uint32_t *out) {
    REG(0x40021014) |= 1;
    out[0] = 0x96a5;
    out[1] = 0;
    REG(0x40020048) = 1;
    REG(0x4002004c) = SPI + 12;
    REG(0x40020050) = (uintptr_t)&out[1];
    REG(0x4002005c) = 1;
    REG(0x40020060) = SPI + 12;
    REG(0x40020064) = (uintptr_t)&out[0];
    REG(0x40020044) = 0x501;
    REG(0x40020058) = 0x511;
    REG(SPI) = 0xb5c;
    uint32_t start = CYCLE;
    REG(SPI + 4) = 3;
    out[2] = wait_flag(0x40020000, 0x22000, 0x22000, 128);
    out[3] = CYCLE - start;
    out[4] = REG(SPI + 8);
    REG(SPI + 4) = 0;
    REG(SPI) = 0;
    REG(0x40020044) = 0;
    REG(0x40020058) = 0;
}

static NOINLINE void adc_pair(volatile uint32_t *out) {
    const uint32_t primary = 0x40012400u;
    REG(ADC + 16) = 7;
    REG(ADC) = 0;
    REG(primary + 4) = 6u << 16;
    REG(primary + 16) = 7u << 3;
    REG(primary + 0x34) = 1;
    REG(primary + 8) = 0x1e0101;
    for (unsigned i = 0; i < 80; ++i) __asm volatile("nop");
    REG(primary + 8) = 0x1e0109;
    out[0] = wait_flag(primary + 8, 8, 0, 512);
    REG(primary + 8) = 0x1e0105;
    out[1] = wait_flag(primary + 8, 4, 0, 512);
    uint32_t start = CYCLE;
    REG(primary + 8) = 0x5e0101;
    out[2] = wait_flag(primary, 2, 2, 128);
    out[3] = CYCLE - start;
    out[4] = REG(ADC);
    out[5] = REG(primary + 0x4c);
    out[6] = REG(ADC + 0x4c);
    REG(primary + 8) = 0;
}

static NOINLINE void flash_test(volatile uint32_t *out) {
    REG(FLASH + 4) = 0x45670123;
    REG(FLASH + 4) = 0xcdef89ab;
    REG(FLASH + 12) = 0x34;
    REG(FLASH + 16) = 1;
    uint32_t start = CYCLE;
    *(volatile uint16_t *)PAGE = 0x56a3;
    out[0] = wait_flag(FLASH + 12, 1, 0, 2048);
    out[1] = CYCLE - start;
    if (out[0] != 32) return;
    out[2] = REG(PAGE);
    REG(FLASH + 12) = 0x34;
    REG(FLASH + 16) = 2;
    REG(FLASH + 20) = PAGE;
    start = CYCLE;
    REG(FLASH + 16) = 0x42;
    out[3] = wait_flag(FLASH + 12, 1, 0, 100000);
    out[4] = CYCLE - start;
    if (out[3] != 32) return;
    out[5] = REG(PAGE);
    REG(FLASH + 16) = 0x80;
    out[6] = REG(FLASH + 16);
}

void Reset_Handler(void) {
    OUTPUT[0] = 0;
    REG(0xe000edfc) |= 1u << 24;
    REG(0xe0001000) |= 1;
    REG(0x4002101c) = 1u << 14;
    REG(0x40021018) = (3u << 9) | 4u;
    REG(0x40010800) &= ~255u; /* PA0 and PA1 analog input. No alternate-function outputs. */
    for (unsigned i = 0; i < 16; ++i) spi_frame(i, OUTPUT + 4 + 4 * i);
    REG(SPI) = 0;
    spi_dma(OUTPUT + 108);
    REG(ADC + 8) = 0x1e0001;
    for (unsigned i = 0; i < 80; ++i) __asm volatile("nop");
    REG(ADC + 8) = 0x1e0009;
    OUTPUT[1] = wait_flag(ADC + 8, 8, 0, 512);
    REG(ADC + 8) = 0x1e0005;
    OUTPUT[2] = wait_flag(ADC + 8, 4, 0, 512);
    for (unsigned i = 0; i < 8; ++i) adc_sample(i, OUTPUT + 68 + 4 * i);
    adc_pair(OUTPUT + 116);
    REG(ADC + 8) = 0;
    /* Explicit per-run opt-in for the 1 KiB scratch page. */
    if (OUTPUT[3] == PAGE) {
        OUTPUT[3] = 0;
        flash_test(OUTPUT + 100);
    }
    OUTPUT[0] = 0xf103a203;
    for (;;) {}
}
