#include <stdint.h>

#define REG(address) (*(volatile uint32_t *)(address))
#define GPIO_OUT REG(0x60000300u)
#define GPIO_SET REG(0x60000304u)
#define GPIO_CLEAR REG(0x60000308u)
#define GPIO_ENABLE REG(0x6000030cu)
#define GPIO_ENABLE_SET REG(0x60000310u)
#define GPIO_ENABLE_CLEAR REG(0x60000314u)
#define GPIO_IN REG(0x60000318u)
#define GPIO_MUX_MASK 0x130u
#define GPIO_PULLUP 0x80u
#define UART0_FIFO REG(0x60000000u)
#define UART0_DIVIDER REG(0x60000014u)
#define UART0_STATUS REG(0x6000001cu)
#define UART1_FIFO REG(0x60000f00u)
#define UART1_DIVIDER REG(0x60000f14u)
#define UART1_STATUS REG(0x60000f1cu)
#define UART1_CONFIG REG(0x60000f20u)
#define SPI1_COMMAND REG(0x60000100u)
#define SPI1_CLOCK REG(0x60000118u)
#define SPI1_USER REG(0x6000011cu)
#define SPI1_USER1 REG(0x60000120u)
#define SPI1_SLAVE REG(0x60000130u)
#define SPI1_WORD(index) REG(0x60000140u + 4u * (index))
#define RTC_USER_WORD(index) REG(0x600012f0u + 4u * (index))

static const uint32_t gpio_mux[] = {0x60000834u, 0x60000818u, 0x60000838u, 0x60000814u};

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

uint32_t monitor_gpio_pulse(unsigned gpio, uint32_t cycles) {
    if ((gpio != 0 && gpio != 2) || cycles < 5200u || cycles > 156000u) return 16;
    const uint32_t pin = 1u << gpio;
    volatile uint32_t *mux_reg = (volatile uint32_t *)(uintptr_t)gpio_mux[gpio];
    if (GPIO_ENABLE & pin) return 4;
    uint32_t mux = *mux_reg;
    *mux_reg = (mux & ~GPIO_MUX_MASK) | GPIO_PULLUP;
    uint32_t settle = count_cycles();
    while (count_cycles() - settle < 8000u) { }
    if (!(GPIO_IN & pin)) {
        *mux_reg = mux;
        return 8;
    }
    uint32_t old_out = GPIO_OUT & pin;
    GPIO_CLEAR = pin;
    GPIO_ENABLE_SET = pin;
    uint32_t start = count_cycles();
    while (count_cycles() - start < cycles) { }
    uint32_t low = !(GPIO_IN & pin);
    GPIO_ENABLE_CLEAR = pin;
    if (old_out) GPIO_SET = pin;
    start = count_cycles();
    while (count_cycles() - start < 8000u) { }
    uint32_t result = low | ((GPIO_IN & pin) ? 2u : 0u);
    *mux_reg = mux;
    return result;
}

uint32_t monitor_test_gpio(void) { return monitor_gpio_pulse(2, 52000); }

uint32_t monitor_test_mux(unsigned gpio, unsigned selector) {
    /* GP10 drives the ESP RX pad while the tunnel is open. Do not select
       I2S data or XTAL clock output on that pad. */
    static const uint8_t selectors[] = {0x13, 0x1b, 0x17, 0x09};
    if (gpio >= 4u || selector >= 8u || !(selectors[gpio] & (1u << selector))) return 0;
    volatile uint32_t *reg = (volatile uint32_t *)(uintptr_t)gpio_mux[gpio];
    const uint32_t saved = *reg;
    const uint32_t bits = ((selector & 3u) << 4) | ((selector & 4u) << 6);
    *reg = (saved & ~GPIO_MUX_MASK) | bits;
    const uint32_t selected = *reg;
    *reg = saved;
    return ((selected & GPIO_MUX_MASK) == bits ? 1u : 0u) |
           (*reg == saved ? 2u : 0u);
}

uint32_t monitor_test_uart_tx(unsigned byte, unsigned count, unsigned backup) {
    volatile uint32_t *status = backup ? &UART0_STATUS : &UART1_STATUS;
    volatile uint32_t *fifo = backup ? &UART0_FIFO : &UART1_FIFO;
    if (byte > 255u || !count || count > 16u || (*status & 0x00ff0000u) || (GPIO_ENABLE & 4u)) return 0;
    const uint32_t saved_mux = REG(0x60000838u);
    const uint32_t saved_div = UART1_DIVIDER, saved_conf = UART1_CONFIG;
    if (!backup) {
        UART1_DIVIDER = UART0_DIVIDER;
        UART1_CONFIG = (3u << 2) | (1u << 4); /* 8N1 */
    }
    REG(0x60000838u) = (saved_mux & ~GPIO_MUX_MASK) | (backup ? 1u << 8 : 2u << 4);
    for (unsigned i = 0; i < count; ++i) *fifo = byte;
    uint32_t start = count_cycles();
    while ((*status & 0x00ff0000u) && count_cycles() - start < 100000u) { }
    const uint32_t done = !(*status & 0x00ff0000u);
    start = count_cycles();
    while (count_cycles() - start < 5200u) { } /* Allow the last stop bit to leave the shifter. */
    REG(0x60000838u) = saved_mux;
    if (!backup) {
        UART1_CONFIG = saved_conf;
        UART1_DIVIDER = saved_div;
    }
    return done;
}

uint32_t monitor_test_storage(unsigned rtc, uint32_t value) {
    if (rtc > 1u || (!rtc && SPI1_COMMAND)) return 0;
    uint32_t saved[4];
    for (unsigned i = 0; i < 4u; ++i) saved[i] = rtc ? RTC_USER_WORD(i) : SPI1_WORD(i);
    for (unsigned i = 0; i < 4u; ++i) {
        uint32_t next = value ^ (0x9e3779b9u * i);
        if (rtc) RTC_USER_WORD(i) = next;
        else SPI1_WORD(i) = next;
    }
    uint32_t pass = 0;
    for (unsigned i = 0; i < 4u; ++i) {
        uint32_t observed = rtc ? RTC_USER_WORD(i) : SPI1_WORD(i);
        if (observed == (value ^ (0x9e3779b9u * i))) pass |= 1u << i;
    }
    for (unsigned i = 0; i < 4u; ++i) {
        if (rtc) RTC_USER_WORD(i) = saved[i];
        else SPI1_WORD(i) = saved[i];
        if ((rtc ? RTC_USER_WORD(i) : SPI1_WORD(i)) != saved[i]) pass &= ~(1u << i);
    }
    return pass;
}

uint32_t monitor_test_hspi(unsigned bits, uint32_t value) {
    enum { START = 1u << 18, MOSI = 1u << 27, SLAVE_MODE = 1u << 30 };
    if (!bits || bits > 32u || SPI1_COMMAND || (SPI1_SLAVE & SLAVE_MODE)) return 0;
    const uint32_t clock = SPI1_CLOCK, user = SPI1_USER, user1 = SPI1_USER1, word = SPI1_WORD(0);
    SPI1_CLOCK = (39u << 18) | (7u << 12) | (3u << 6) | 7u;
    SPI1_USER = MOSI;
    SPI1_USER1 = (bits - 1u) << 17;
    SPI1_WORD(0) = value;
    SPI1_COMMAND = START;
    uint32_t start = count_cycles();
    uint32_t busy = SPI1_COMMAND & START;
    while ((SPI1_COMMAND & START) && count_cycles() - start < 20000u) { }
    const uint32_t done = !(SPI1_COMMAND & START);
    SPI1_WORD(0) = word;
    SPI1_USER1 = user1;
    SPI1_USER = user;
    SPI1_CLOCK = clock;
    return (busy ? 1u : 0u) | (done ? 2u : 0u) |
           ((SPI1_CLOCK == clock && SPI1_USER == user && SPI1_USER1 == user1 && SPI1_WORD(0) == word) ? 4u : 0u);
}

uint32_t monitor_timer_window(unsigned divisor, uint32_t ticks) {
    if (divisor > 2u || ticks < 32u || ticks > 100000u || (ticks << (divisor * 4u)) > 250000u) return 0;
    if (TIMER_CONTROL & 0x80u) return 0;
    uint32_t old = TIMER_CONTROL, old_load = TIMER_LOAD;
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

uint32_t monitor_test_timer(unsigned divisor) {
    return monitor_timer_window(divisor, divisor == 0 ? 80000u : divisor == 1 ? 5000u : 320u);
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

uint32_t monitor_dma_window(unsigned size, uint32_t seed, unsigned route_ws) {
    if (size < 4u || size > 64u || (size & 3u)) return 0;
    enum { EOF = 1u << 17, DESC_ERROR = 1u << 20, LINK_START = 1u << 29, LINK_STOP = 1u << 28, TX_START = 1u << 8 };
    if ((I2S_CONFIG & 0x300u) || !(SLC_RX_LINK & (1u << 31)) || !(SLC_TX_LINK & (1u << 31))) return 0;
    if (route_ws && (GPIO_ENABLE & 4u)) return 0;
    const uint32_t mux = REG(0x60000838u);
    uint32_t i2s = I2S_CONFIG, fifo = I2S_FIFO_CONFIG, channels = I2S_CHANNEL_CONFIG;
    uint32_t slc = SLC_CONFIG, desc = SLC_RX_DESC_CONFIG;
    uint32_t rx = SLC_RX_LINK & 0xfffffu, tx = SLC_TX_LINK & 0xfffffu;
    int clock = rom_i2c_readReg_Mask(0x67, 4, 4, 7, 7);
    rom_i2c_writeReg_Mask(0x67, 4, 4, 7, 7, 1);
    /* Two bounded TX buffers, with EOF requested only on the second. */
    for (unsigned i = 0; i < 32; ++i) samples[i] = seed ^ (0x9e3779b9u * i);
    const uint32_t owned = (1u << 31) | (size << 12) | size;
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
    if (route_ws) REG(0x60000838u) = (mux & ~GPIO_MUX_MASK) | (1u << 4);
    I2S_CONFIG |= TX_START;
    uint32_t start = count_cycles();
    uint32_t flags;
    do { flags = SLC_RAW; } while (!(flags & (EOF | DESC_ERROR)) && count_cycles() - start < 4000000u);
    uint32_t eof_address = SLC_RX_EOF_ADDRESS;
    if (route_ws && (flags & EOF)) {
        start = count_cycles();
        while (count_cycles() - start < 52000u) { }
    }
    I2S_CONFIG &= ~TX_START;
    if (route_ws) REG(0x60000838u) = mux;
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

uint32_t monitor_test_dma(void) { return monitor_dma_window(64, 0x55aa0000u, 0); }
