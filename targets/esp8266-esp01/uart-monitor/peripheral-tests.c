#include <stdint.h>

#define REG(address) (*(volatile uint32_t *)(address))
#define GPIO_OUT REG(0x60000300u)
#define GPIO_SET REG(0x60000304u)
#define GPIO_CLEAR REG(0x60000308u)
#define GPIO_ENABLE REG(0x6000030cu)
#define GPIO_ENABLE_SET REG(0x60000310u)
#define GPIO_ENABLE_CLEAR REG(0x60000314u)
#define GPIO_IN REG(0x60000318u)
#define GPIO2_MUX REG(0x60000838u)

#define TIMER_LOAD REG(0x60000600u)
#define TIMER_COUNT REG(0x60000604u)
#define TIMER_CONTROL REG(0x60000608u)
#define TIMER_INTERRUPT REG(0x6000060cu)
#define FRC2_COUNT REG(0x60000624u)
#define FRC2_CONTROL REG(0x60000628u)

#define SLC_CONFIG REG(0x60000b00u)
#define SLC_RAW REG(0x60000b04u)
#define SLC_CLEAR REG(0x60000b10u)
#define SLC_RX_LINK REG(0x60000b24u)
#define SLC_TX_LINK REG(0x60000b28u)
#define SLC_RX_EOF_ADDRESS REG(0x60000b48u)
#define SLC_RX_DESC_CONFIG REG(0x60000b5cu)
#define I2S_CONFIG REG(0x60000e08u)
#define I2S_FIFO_CONFIG REG(0x60000e20u)
#define I2S_CHANNEL_CONFIG REG(0x60000e2cu)

extern int rom_i2c_readReg_Mask(int, int, int, int, int);
extern void rom_i2c_writeReg_Mask(int, int, int, int, int, int);

static uint32_t count_cycles(void) {
    uint32_t count;
    __asm__ volatile ("rsr.ccount %0" : "=a"(count) :: "memory");
    return count;
}

uint32_t monitor_test_gpio(void) {
    const uint32_t pin = 1u << 2;
    if (GPIO_ENABLE & pin) return 4;
    uint32_t mux = GPIO2_MUX;
    GPIO2_MUX = (mux & ~0x130u) | 0x80u;
    uint32_t settle = count_cycles();
    while (count_cycles() - settle < 8000u) { }
    if (!(GPIO_IN & pin)) {
        GPIO2_MUX = mux;
        return 8;
    }
    uint32_t old_out = GPIO_OUT & pin;
    GPIO_CLEAR = pin;
    GPIO_ENABLE_SET = pin;
    uint32_t start = count_cycles();
    while (count_cycles() - start < 52000u) { }
    uint32_t low = !(GPIO_IN & pin);
    GPIO_ENABLE_CLEAR = pin;
    if (old_out) GPIO_SET = pin;
    start = count_cycles();
    while (count_cycles() - start < 8000u) { }
    uint32_t result = low | ((GPIO_IN & pin) ? 2u : 0u);
    GPIO2_MUX = mux;
    return result;
}

uint32_t monitor_test_timer(unsigned divisor) {
    if (TIMER_CONTROL & 0x80u) return 0;
    uint32_t old = TIMER_CONTROL, old_load = TIMER_LOAD;
    const uint32_t ticks = divisor == 0 ? 80000u : divisor == 1 ? 5000u : 320u;
    TIMER_CONTROL = 0x81u | (divisor << 2); /* Enabled, level interrupt. */
    TIMER_INTERRUPT = 0;
    uint32_t start = count_cycles();
    TIMER_LOAD = ticks;
    uint32_t first;
    do { first = TIMER_COUNT; } while ((!first || first > ticks) && count_cycles() - start < 10000u);
    while (!(TIMER_CONTROL & 0x100u) && count_cycles() - start < 1000000u) { }
    uint32_t elapsed = count_cycles() - start;
    uint32_t expired = TIMER_CONTROL & 0x100u;
    /* Move away from the zero-count level before clearing a level alarm. */
    TIMER_LOAD = 0x7fffffu;
    uint32_t clear_start = count_cycles();
    do { TIMER_INTERRUPT = 0; } while ((TIMER_CONTROL & 0x100u) && count_cycles() - clear_start < 2000u);
    if (TIMER_CONTROL & 0x100u) expired = 0;
    TIMER_CONTROL = 0;
    TIMER_LOAD = old_load;
    TIMER_CONTROL = old;
    if (!expired) return 0x80000000u | elapsed;
    if (!first || first > ticks) return 0x40000000u | first;
    return elapsed;
}

uint32_t monitor_test_frc2(void) {
    uint32_t saved = FRC2_CONTROL;
    FRC2_CONTROL = saved | 0x80u;
    uint32_t start = count_cycles(), ticks = FRC2_COUNT;
    while (count_cycles() - start < 52000u) { }
    uint32_t elapsed = FRC2_COUNT - ticks;
    FRC2_CONTROL = saved;
    return elapsed;
}

typedef struct descriptor {
    uint32_t control;
    uint32_t *buffer;
    struct descriptor *next;
} descriptor;

static uint32_t samples[32];
static descriptor chain[3];

uint32_t monitor_test_dma(void) {
    enum { EOF = 1u << 17, DESC_ERROR = 1u << 20, LINK_START = 1u << 29, LINK_STOP = 1u << 28, TX_START = 1u << 8 };
    if ((I2S_CONFIG & 0x300u) || !(SLC_RX_LINK & (1u << 31)) || !(SLC_TX_LINK & (1u << 31))) return 0;
    uint32_t i2s = I2S_CONFIG, fifo = I2S_FIFO_CONFIG, channels = I2S_CHANNEL_CONFIG;
    uint32_t slc = SLC_CONFIG, desc = SLC_RX_DESC_CONFIG;
    uint32_t rx = SLC_RX_LINK & 0xfffffu, tx = SLC_TX_LINK & 0xfffffu;
    int clock = rom_i2c_readReg_Mask(0x67, 4, 4, 7, 7);
    rom_i2c_writeReg_Mask(0x67, 4, 4, 7, 7, 1);
    /* Two 64-byte TX buffers, with EOF requested only on the second. */
    for (unsigned i = 0; i < 32; ++i) samples[i] = 0x55aa0000u | i;
    const uint32_t owned = (1u << 31) | (64u << 12) | 64u;
    chain[0] = (descriptor){owned, samples, &chain[1]};
    chain[1] = (descriptor){owned | (1u << 30), samples + 16, 0};
    chain[2] = (descriptor){owned, samples, 0};
    __asm__ volatile ("memw" ::: "memory");
    SLC_CONFIG = slc | 3u;
    SLC_CONFIG = (slc & ~0x3003u) | 0x1000u;
    SLC_CLEAR = EOF | DESC_ERROR;
    SLC_RX_DESC_CONFIG = (desc & ~((1u << 19) | (1u << 18) | (1u << 20))) | (3u << 16);
    I2S_CONFIG = 15u;
    I2S_CONFIG = (8u << 22) | (14u << 16) | (1u << 10) | (3u << 6);
    I2S_FIFO_CONFIG = (fifo & ~(0x3fu << 13)) | (1u << 12);
    I2S_CHANNEL_CONFIG = 0;
    SLC_TX_LINK = LINK_START | ((uintptr_t)&chain[2] & 0xfffffu);
    SLC_RX_LINK = LINK_START | ((uintptr_t)&chain[0] & 0xfffffu);
    I2S_CONFIG |= TX_START;
    uint32_t start = count_cycles();
    uint32_t flags;
    do { flags = SLC_RAW; } while (!(flags & (EOF | DESC_ERROR)) && count_cycles() - start < 4000000u);
    uint32_t eof_address = SLC_RX_EOF_ADDRESS;
    I2S_CONFIG &= ~TX_START;
    SLC_RX_LINK = LINK_STOP;
    SLC_TX_LINK = LINK_STOP;
    SLC_CONFIG = slc | 3u;
    SLC_CONFIG = slc;
    SLC_RX_LINK = rx;
    SLC_TX_LINK = tx;
    SLC_RX_DESC_CONFIG = desc;
    SLC_CLEAR = EOF | DESC_ERROR;
    I2S_CHANNEL_CONFIG = channels;
    I2S_FIFO_CONFIG = fifo;
    I2S_CONFIG = i2s;
    rom_i2c_writeReg_Mask(0x67, 4, 4, 7, 7, clock);
    return ((flags & EOF) ? 1u : 0u) | ((flags & DESC_ERROR) ? 2u : 0u) |
           (eof_address == (uintptr_t)&chain[1] ? 4u : 0u);
}
