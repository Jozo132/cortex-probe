typedef unsigned int uint32_t;
_Static_assert(sizeof(uint32_t) == 4, "Expected 32-bit registers");

#define REGISTER(address) (*(volatile uint32_t *)(address))
#define UINT32_C(value) value##u

__attribute__((section(".mailbox"), used)) volatile uint32_t mailbox[6];

enum {
    GPIO_A = 0x40010800u, GPIO_B = 0x40010c00u,
    IWDG = 0x40003000u, DBGMCU_CR = 0xe0042004u,
    SYSTICK = 0xe000e010u, TICK_MASK = 0xffffffu,
    QUEUE_DEPTH = 4, TICKS_PER_US = 8, MAX_HOLD_US = 20000,
    PATTERN_BASE = 0x20000400u, PATTERN_MAX = 512, MIN_DWELL_US = 40,
    SAMPLE_BASE = 0x20000c00u, SAMPLE_MAX = 1024, LOCK_KEY = 1u << 16,
    EXTI = 0x40010400u, AFIO = 0x40010000u, RCC = 0x40021000u, NVIC = 0xe000e100u,
    SNAPSHOT = 1, DRIVE = 2, PATTERNS = 3, LOCK_INPUTS = 4, ACQUIRE = 5, EXTERNAL_IRQ = 6, PWM = 7,
    LOCK_ANALOG = 8, ADC_READ = 9, DMA_COPY = 10,
    LOCK_SERIAL = 11, UART_IO = 12, SPI_RX = 13,
    ADC_TIMER_DMA = 14, CPU_ALU = 15,
    OK = 1, INVALID = 2, CANCELLED = 3, WATCHDOG_UNAVAILABLE = 4, OVERRUN = 5,
};

typedef struct {
    uint32_t request, operation, mask, value, hold_us, cancel;
    uint32_t complete, status, started, ended, input_a, input_b;
} command_t;

typedef struct {
    uint32_t magic, version, depth, command_bytes, capabilities, reset_flags;
    command_t commands[QUEUE_DEPTH];
} runtime_t;

__attribute__((section(".runtime_mailbox"), used)) static volatile runtime_t runtime;
_Static_assert(sizeof(command_t) == 48 && sizeof(runtime_t) == 216, "Runtime mailbox ABI");

static inline void publish(void) {
    __asm__ volatile("dmb" ::: "memory");
}

static uint32_t ticks(void) {
    return TICK_MASK - REGISTER(SYSTICK + 8);
}

static void set_mode(uint32_t port, uint32_t mask, uint32_t mode) {
    for (unsigned bank = 0; bank < 2; ++bank) {
        uint32_t pins = (mask >> (8 * bank)) & 0xffu;
        if (!pins) continue;
        uint32_t address = port + 4 * bank;
        uint32_t config = REGISTER(address);
        for (unsigned pin = 0; pin < 8; ++pin) {
            if (pins & (1u << pin)) {
                unsigned shift = 4 * pin;
                config = (config & ~(0xfu << shift)) | (mode << shift);
            }
        }
        REGISTER(address) = config;
    }
}

static uint32_t port_b_bits(uint32_t logical) {
    return ((logical >> 15) & 1u) | ((logical >> 5) & 0x3c0u);
}

static void preload(uint32_t port, uint32_t mask, uint32_t value) {
    REGISTER(port + 16) = (mask & value) | ((mask & ~value) << 16);
}

static int lock_port(uint32_t port, uint32_t mask) {
    uint32_t address = port + 24;
    if (!(REGISTER(address) & LOCK_KEY)) {
        REGISTER(address) = LOCK_KEY | mask;
        REGISTER(address) = mask;
        REGISTER(address) = LOCK_KEY | mask;
        (void)REGISTER(address);
    }
    return (REGISTER(address) & (LOCK_KEY | mask)) == (LOCK_KEY | mask);
}

static int inputs_locked(void) {
    return (REGISTER(GPIO_A + 24) & (LOCK_KEY | 0x7ffu)) == (LOCK_KEY | 0x7ffu) &&
           (REGISTER(GPIO_B + 24) & (LOCK_KEY | 0x3c1u)) == (LOCK_KEY | 0x3c1u);
}

static uint32_t capture(volatile command_t *command, uint32_t sequence, uint32_t count, uint32_t dwell) {
    uint32_t start = ticks();
    for (uint32_t index = 0; index < count; ++index) {
        uint32_t boundary = index * dwell;
        uint32_t elapsed;
        do {
            elapsed = (ticks() - start) & TICK_MASK;
        } while (elapsed < boundary && command->cancel != sequence);
        if (command->cancel == sequence) return CANCELLED;
        if (elapsed - boundary >= dwell / 3) return OVERRUN;
        uint32_t port_a = REGISTER(GPIO_A + 8);
        uint32_t port_b = REGISTER(GPIO_B + 8);
        uint32_t sample = (port_a & 0x7ffu) | ((port_b & 0x3c0u) << 5) | ((port_b & 1u) << 15);
        uint32_t address = SAMPLE_BASE + (index & ~1u) * 2;
        if (index & 1u) REGISTER(address) |= sample << 16;
        else REGISTER(address) = sample;
    }
    return OK;
}

static int watchdog_active;

static int arm_watchdog(void) {
    REGISTER(DBGMCU_CR) &= ~(1u << 8);
    if (REGISTER(DBGMCU_CR) & (1u << 8)) return 0;
    if (watchdog_active) {
        REGISTER(IWDG) = 0xaaaau;
        return 1;
    }
    REGISTER(IWDG) = 0xccccu;
    REGISTER(IWDG) = 0x5555u;
    REGISTER(IWDG + 4) = 0;
    REGISTER(IWDG + 8) = 1023;
    uint32_t start = ticks();
    while (REGISTER(IWDG + 12) & 3u) {
        if (((ticks() - start) & TICK_MASK) >= 1000 * TICKS_PER_US) return 0;
    }
    if (REGISTER(IWDG + 4) != 0 || REGISTER(IWDG + 8) != 1023) return 0;
    REGISTER(IWDG) = 0xaaaau;
    watchdog_active = 1;
    return 1;
}

static uint32_t drive(volatile command_t *command, uint32_t sequence, uint32_t mask,
                      uint32_t initial, uint32_t count, uint32_t dwell) {
    if (!arm_watchdog()) return WATCHDOG_UNAVAILABLE;
    if (command->cancel == sequence) return CANCELLED;
    uint32_t mask_a = mask & 0x7ffu;
    uint32_t mask_b = port_b_bits(mask);
    preload(GPIO_A, mask_a, initial);
    preload(GPIO_B, mask_b, port_b_bits(initial));
    uint32_t start = ticks();
    set_mode(GPIO_A, mask_a, 2);
    set_mode(GPIO_B, mask_b, 2);
    uint32_t status = OK;
    for (uint32_t index = 1; index <= count; ++index) {
        uint32_t boundary = index * dwell;
        uint32_t elapsed;
        do {
            elapsed = (ticks() - start) & TICK_MASK;
        } while (elapsed < boundary && command->cancel != sequence);
        if (command->cancel == sequence) {
            status = CANCELLED;
            break;
        }
        if (index == count) break;
        if (elapsed - boundary >= dwell / 4) {
            status = OVERRUN;
            break;
        }
        uint32_t pattern = REGISTER(PATTERN_BASE + 4 * index);
        preload(GPIO_A, mask_a, pattern);
        preload(GPIO_B, mask_b, port_b_bits(pattern));
    }
    set_mode(GPIO_A, mask_a, 4);
    set_mode(GPIO_B, mask_b, 4);
    return status;
}

static volatile uint32_t exti_pin, exti_port, event_count, event_overflow;

void Exti_Handler(void) {
    uint32_t pin = exti_pin;
    if (!(REGISTER(EXTI + 20) & pin)) return;
    uint32_t stamp = ticks();
    uint32_t level = (REGISTER(exti_port + 8) & pin) != 0;
    REGISTER(EXTI + 20) = pin;
    uint32_t index = event_count;
    if (index >= 128) {
        event_overflow = 1;
        REGISTER(EXTI) &= ~pin;
        return;
    }
    REGISTER(SAMPLE_BASE + 8 + 8 * index) = stamp;
    REGISTER(SAMPLE_BASE + 12 + 8 * index) = level;
    event_count = index + 1;
}

static uint32_t external_irq(volatile command_t *command, uint32_t sequence, uint32_t channel,
                             uint32_t edges, uint32_t hold_us) {
    unsigned port = channel >= 11;
    unsigned pin = !port ? channel : channel == 15 ? 0 : channel - 5;
    uint32_t bit = 1u << pin;
    unsigned irq = pin < 5 ? pin + 6 : pin < 10 ? 23 : 40;
    uint32_t nvic_offset = 4 * (irq / 32);
    uint32_t nvic_bit = 1u << (irq % 32);
    if ((REGISTER(EXTI) | REGISTER(EXTI + 20)) & bit || (REGISTER(NVIC + nvic_offset) & nvic_bit)) return INVALID;

    uint32_t clocks = REGISTER(RCC + 24);
    REGISTER(RCC + 24) = clocks | 1u;
    (void)REGISTER(RCC + 24);
    uint32_t config = AFIO + 8 + 4 * (pin / 4);
    uint32_t previous_config = REGISTER(config);
    uint32_t shift = 4 * (pin % 4);
    REGISTER(config) = (previous_config & ~(15u << shift)) | (port << shift);
    uint32_t rising = REGISTER(EXTI + 8), falling = REGISTER(EXTI + 12);
    REGISTER(EXTI + 8) = (rising & ~bit) | ((edges & 1u) ? bit : 0);
    REGISTER(EXTI + 12) = (falling & ~bit) | ((edges & 2u) ? bit : 0);
    REGISTER(EXTI + 20) = bit;
    exti_pin = bit;
    exti_port = port ? GPIO_B : GPIO_A;
    event_count = event_overflow = 0;
    REGISTER(NVIC + 0x180u + nvic_offset) = nvic_bit;
    REGISTER(NVIC + nvic_offset) = nvic_bit;
    REGISTER(EXTI) |= bit;
    __asm__ volatile("cpsie i" ::: "memory");
    uint32_t start = ticks();
    while (((ticks() - start) & TICK_MASK) < hold_us * TICKS_PER_US && command->cancel != sequence && !event_overflow) {}
    __asm__ volatile("cpsid i" ::: "memory");
    REGISTER(EXTI) &= ~bit;
    REGISTER(NVIC + 0x80u + nvic_offset) = nvic_bit;
    REGISTER(EXTI + 8) = rising;
    REGISTER(EXTI + 12) = falling;
    REGISTER(EXTI + 20) = bit;
    REGISTER(NVIC + 0x180u + nvic_offset) = nvic_bit;
    REGISTER(config) = previous_config;
    REGISTER(RCC + 24) = clocks;
    REGISTER(SAMPLE_BASE) = event_count;
    REGISTER(SAMPLE_BASE + 4) = event_overflow;
    return event_overflow ? OVERRUN : command->cancel == sequence ? CANCELLED : OK;
}

static uint32_t timer_pwm(volatile command_t *command, uint32_t sequence, uint32_t number,
                          uint32_t period, uint32_t high, uint32_t hold_us) {
    uint32_t clocks = REGISTER(RCC + 24);
    REGISTER(RCC + 24) = clocks | 1u;
    (void)REGISTER(RCC + 24);
    uint32_t map = REGISTER(AFIO + 4);
    REGISTER(RCC + 24) = clocks;
    if (map & 0x1fc0u) return INVALID;

    uint32_t timer = number == 1 ? 0x40012c00u : 0x40000000u + (number - 2) * 0x400u;
    uint32_t clock_register = RCC + (number == 1 ? 24 : 28);
    uint32_t reset_register = clock_register - 12;
    uint32_t timer_bit = number == 1 ? 1u << 11 : 1u << (number - 2);
    uint32_t old_clock = REGISTER(clock_register);
    if ((old_clock & timer_bit) || (REGISTER(reset_register) & timer_bit)) return INVALID;
    if (!arm_watchdog()) return WATCHDOG_UNAVAILABLE;
    if (command->cancel == sequence) return CANCELLED;
    REGISTER(clock_register) = old_clock | timer_bit;
    (void)REGISTER(clock_register);
    REGISTER(reset_register) |= timer_bit;
    REGISTER(reset_register) &= ~timer_bit;

    REGISTER(timer + 0x28) = 7;
    REGISTER(timer + 0x2c) = period - 1;
    REGISTER(timer + 0x34) = high;
    REGISTER(timer + 0x18) = 6u << 4;
    REGISTER(timer + 0x14) = 1;
    uint32_t port = number == 4 ? GPIO_B : GPIO_A;
    uint32_t pin = number == 1 ? 1u << 8 : number == 2 ? 1u : 1u << 6;
    preload(port, pin, 0);
    set_mode(port, pin, 0xau);
    uint32_t start = ticks();
    REGISTER(timer + 0x20) = 1;
    if (number == 1) REGISTER(timer + 0x44) = 1u << 15;
    REGISTER(timer) = 1;
    while (((ticks() - start) & TICK_MASK) < hold_us * TICKS_PER_US && command->cancel != sequence) {}
    set_mode(port, pin, 4);
    REGISTER(timer + 0x20) = 0;
    REGISTER(timer) = 0;
    REGISTER(reset_register) |= timer_bit;
    REGISTER(reset_register) &= ~timer_bit;
    REGISTER(clock_register) = old_clock;
    return command->cancel == sequence ? CANCELLED : OK;
}

static int wait_register(uint32_t address, uint32_t mask, uint32_t expect, uint32_t timeout_us) {
    uint32_t start = ticks();
    do {
        if ((REGISTER(address) & mask) == expect) return 1;
    } while (((ticks() - start) & TICK_MASK) < timeout_us * TICKS_PER_US);
    return 0;
}

static void store_sample(uint32_t index, uint32_t sample) {
    uint32_t address = SAMPLE_BASE + (index & ~1u) * 2;
    if (index & 1u) REGISTER(address) |= sample << 16;
    else REGISTER(address) = sample;
}

static uint32_t adc_read(volatile command_t *command, uint32_t sequence, uint32_t setup,
                         uint32_t count, uint32_t dwell) {
    unsigned number = (setup >> 8) & 1u;
    unsigned channel = setup & 31u;
    unsigned sample_time = (setup >> 5) & 7u;
    if (channel < 8 && (!inputs_locked() || ((REGISTER(GPIO_A) >> (4 * channel)) & 15u))) return INVALID;
    if (channel == 8 && (!inputs_locked() || (REGISTER(GPIO_B) & 15u))) return INVALID;
    if (channel >= 9 && (channel != 17 || number)) return INVALID;
    uint32_t clock = REGISTER(RCC + 24);
    uint32_t bit = 1u << (9 + number);
    if ((clock | REGISTER(RCC + 12)) & bit) return INVALID;
    uint32_t adc = 0x40012400u + number * 0x400u;
    REGISTER(RCC + 24) = clock | bit;
    (void)REGISTER(RCC + 24);
    REGISTER(RCC + 12) |= bit;
    REGISTER(RCC + 12) &= ~bit;
    uint32_t config = (7u << 17) | (1u << 20) | (channel == 17 ? 1u << 23 : 0u) | 1u;
    REGISTER(adc + 8) = config;
    uint32_t start = ticks();
    while (((ticks() - start) & TICK_MASK) < 20u * TICKS_PER_US) {}
    REGISTER(adc + 8) = config | (1u << 3);
    uint32_t status = OVERRUN;
    if (wait_register(adc + 8, 1u << 3, 0, 1000)) {
        REGISTER(adc + 8) = config | (1u << 2);
        if (wait_register(adc + 8, 1u << 2, 0, 1000)) {
            REGISTER(adc + (channel < 10 ? 16 : 12)) = sample_time << (3 * (channel % 10));
            REGISTER(adc + 0x34) = channel;
            status = OK;
            start = ticks();
            for (uint32_t index = 0; index < count; ++index) {
                while (((ticks() - start) & TICK_MASK) < index * dwell && command->cancel != sequence) {}
                if (command->cancel == sequence) {
                    status = CANCELLED;
                    break;
                }
                REGISTER(adc + 8) = config | (1u << 22);
                if (!wait_register(adc, 2u, 2u, 90)) {
                    status = OVERRUN;
                    break;
                }
                store_sample(index, REGISTER(adc + 0x4c) & 0xfffu);
            }
        }
    }
    REGISTER(adc + 8) = 0;
    REGISTER(RCC + 12) |= bit;
    REGISTER(RCC + 12) &= ~bit;
    REGISTER(RCC + 24) = clock;
    return status;
}

static uint32_t dma_copy(uint32_t setup, uint32_t seed, uint32_t count) {
    uint32_t channel = setup & 7u;
    uint32_t width = (setup >> 4) & 3u;
    uint32_t priority = (setup >> 8) & 3u;
    uint32_t clock = REGISTER(RCC + 20);
    if (!channel || width > 2 || !seed || !count || count > 64 || (setup & ~0x337u) || (clock & 1u)) return INVALID;
    uint32_t bytes = count << width;
    uint32_t words = (bytes + 3) / 4;
    uint32_t source = SAMPLE_BASE;
    uint32_t dest = SAMPLE_BASE + 0x400;
    for (uint32_t index = 0; index < words; ++index) {
        seed ^= seed << 13;
        seed ^= seed >> 17;
        seed ^= seed << 5;
        REGISTER(source + 4 * index) = seed;
        REGISTER(dest + 4 * index) = 0;
    }
    REGISTER(dest + 4 * words) = 0x5aa5c33cu;
    REGISTER(RCC + 20) = clock | 1u;
    (void)REGISTER(RCC + 20);
    uint32_t dma = 0x40020000u;
    uint32_t config = dma + 8 + 20 * (channel - 1);
    uint32_t shift = 4 * (channel - 1);
    uint32_t status = INVALID;
    if (!REGISTER(config)) {
        REGISTER(dma + 4) = 15u << shift;
        REGISTER(config + 4) = count;
        REGISTER(config + 8) = source;
        REGISTER(config + 12) = dest;
        REGISTER(config) = (1u << 14) | (priority << 12) | (width << 10) | (width << 8) | (3u << 6);
        REGISTER(config) |= 1u;
        uint32_t start = ticks();
        uint32_t flags;
        do {
            flags = (REGISTER(dma) >> shift) & 15u;
        } while (!(flags & 10u) && ((ticks() - start) & TICK_MASK) < 2000u * TICKS_PER_US);
        REGISTER(config) &= ~1u;
        REGISTER(config) = 0;
        uint32_t remaining = REGISTER(config + 4);
        REGISTER(config + 4) = 0;
        REGISTER(config + 8) = 0;
        REGISTER(config + 12) = 0;
        REGISTER(dma + 4) = 15u << shift;
        REGISTER(dest + 0x200) = flags;
        REGISTER(dest + 0x204) = remaining;
        status = (flags & 10u) == 2u && !remaining ? OK : OVERRUN;
    }
    REGISTER(RCC + 20) = clock;
    return status;
}

static uint32_t uart_io(volatile command_t *command, uint32_t sequence, uint32_t setup,
                        uint32_t count, uint32_t hold_us) {
    unsigned number = setup & 1u;
    unsigned transmit = (setup >> 1) & 1u;
    unsigned parity = (setup >> 3) & 3u;
    unsigned rate = (setup >> 6) & 3u;
    if (parity > 2 || rate > 2 || !count || count > 4 || hold_us > MAX_HOLD_US || hold_us < 5000) return INVALID;
    if (transmit ? ((REGISTER(GPIO_A + 24) | REGISTER(GPIO_B + 24)) & LOCK_KEY) != 0 : !inputs_locked()) return INVALID;
    uint32_t uart = number ? 0x40004400u : 0x40013800u;
    uint32_t bit = number ? 1u << 17 : 1u << 14;
    uint32_t clock_register = RCC + (number ? 28 : 24);
    uint32_t reset_register = clock_register - 12;
    uint32_t clock = REGISTER(clock_register);
    if ((clock | REGISTER(reset_register)) & bit) return INVALID;
    if (transmit) {
        uint32_t apb2 = REGISTER(RCC + 24);
        REGISTER(RCC + 24) = apb2 | 1u;
        (void)REGISTER(RCC + 24);
        uint32_t map = REGISTER(AFIO + 4);
        REGISTER(RCC + 24) = apb2;
        if (map & (number ? 1u << 3 : 1u << 2)) return INVALID;
        if (!arm_watchdog()) return WATCHDOG_UNAVAILABLE;
    }
    if (command->cancel == sequence) return CANCELLED;
    uint32_t pin = number ? 1u << 2 : 1u << 9;
    uint32_t bit_us = 52u << rate;
    REGISTER(clock_register) = clock | bit;
    (void)REGISTER(clock_register);
    REGISTER(reset_register) |= bit;
    REGISTER(reset_register) &= ~bit;
    REGISTER(uart + 8) = bit_us * TICKS_PER_US;
    REGISTER(uart + 16) = (setup & 32u) ? 2u << 12 : 0;
    uint32_t control = (1u << 13) | ((setup & 4u) ? 1u << 12 : 0) |
                       (parity ? 1u << 10 : 0) | (parity == 2 ? 1u << 9 : 0);
    REGISTER(uart + 12) = control | (transmit ? 1u << 3 : 1u << 2);
    uint32_t start = ticks();
    if (transmit) {
        preload(GPIO_A, pin, pin);
        set_mode(GPIO_A, pin, 0xau);
    }
    uint32_t done = 0;
    uint32_t until = hold_us * TICKS_PER_US;
    do {
        uint32_t elapsed = (ticks() - start) & TICK_MASK;
        uint32_t flags = REGISTER(uart);
        if (transmit) {
            if (done == count && (flags & 64u)) break;
            if (done < count && (flags & 128u) && elapsed >= 14 * bit_us * TICKS_PER_US) {
                REGISTER(uart + 4) = REGISTER(PATTERN_BASE + 4 * done++) & 0x1ffu;
            }
        } else if (flags & 0x2fu) {
            uint32_t data = REGISTER(uart + 4);
            if (!(flags & 32u) && !(flags & 15u)) continue;
            REGISTER(SAMPLE_BASE + 8 + 4 * done++) = (data & 0x1ffu) | ((flags & 15u) << 16);
            if (done == count) break;
        }
    } while (((ticks() - start) & TICK_MASK) < until && command->cancel != sequence);
    if (transmit) set_mode(GPIO_A, pin, 4);
    uint32_t final_status = REGISTER(uart);
    REGISTER(uart + 12) = 0;
    REGISTER(reset_register) |= bit;
    REGISTER(reset_register) &= ~bit;
    REGISTER(clock_register) = clock;
    REGISTER(SAMPLE_BASE) = done;
    REGISTER(SAMPLE_BASE + 4) = final_status;
    return command->cancel == sequence ? CANCELLED : done == count && (!transmit || (final_status & 64u)) ? OK : OVERRUN;
}

static uint32_t spi_receive(volatile command_t *command, uint32_t sequence, uint32_t setup, uint32_t hold_us) {
    uint32_t clock = REGISTER(RCC + 24);
    uint32_t bit = 1u << 12;
    if (!inputs_locked() || ((clock | REGISTER(RCC + 12)) & bit) || (setup & ~15u) ||
        hold_us < 5000 || hold_us > MAX_HOLD_US) return INVALID;
    uint32_t spi = 0x40013000u;
    REGISTER(RCC + 24) = clock | bit;
    (void)REGISTER(RCC + 24);
    REGISTER(RCC + 12) |= bit;
    REGISTER(RCC + 12) &= ~bit;
    uint32_t config = (setup & 3u) | ((setup & 4u) ? 1u << 11 : 0) | ((setup & 8u) ? 1u << 7 : 0);
    REGISTER(spi) = config;
    REGISTER(spi) = config | (1u << 6);
    uint32_t start = ticks();
    uint32_t flags;
    do {
        flags = REGISTER(spi + 8);
        if (flags & 1u) break;
    } while (((ticks() - start) & TICK_MASK) < hold_us * TICKS_PER_US && command->cancel != sequence);
    REGISTER(SAMPLE_BASE) = REGISTER(spi + 12) & 0xffffu;
    REGISTER(SAMPLE_BASE + 4) = flags;
    REGISTER(spi) = 0;
    REGISTER(RCC + 12) |= bit;
    REGISTER(RCC + 12) &= ~bit;
    REGISTER(RCC + 24) = clock;
    return command->cancel == sequence ? CANCELLED : (flags & 1u) && !(flags & 0x70u) ? OK : OVERRUN;
}

static uint32_t timer_adc_dma(volatile command_t *command, uint32_t sequence, uint32_t period,
                              uint32_t count, uint32_t sample_time) {
    if (period < 100 || period > 1000 || count < 4 || count > 32 || period * count > 18000 || sample_time > 7) return INVALID;
    const uint32_t adc = 0x40012400u, timer = 0x40000400u, dma = 0x40020000u;
    uint32_t ahb = REGISTER(RCC + 20), apb2 = REGISTER(RCC + 24), apb1 = REGISTER(RCC + 28);
    uint32_t adc_bit = 1u << 9, timer_bit = 1u << 1;
    if ((ahb & 1u) || ((apb2 | REGISTER(RCC + 12)) & adc_bit) || ((apb1 | REGISTER(RCC + 16)) & timer_bit)) return INVALID;
    REGISTER(RCC + 20) = ahb | 1u;
    REGISTER(RCC + 24) = apb2 | adc_bit;
    REGISTER(RCC + 28) = apb1 | timer_bit;
    (void)REGISTER(RCC + 28);
    REGISTER(RCC + 12) |= adc_bit;
    REGISTER(RCC + 16) |= timer_bit;
    REGISTER(RCC + 12) &= ~adc_bit;
    REGISTER(RCC + 16) &= ~timer_bit;

    REGISTER(timer + 0x28) = 7;
    REGISTER(timer + 0x2c) = period - 1;
    REGISTER(timer + 0x14) = 1;
    REGISTER(timer + 0x10) = 0;
    REGISTER(timer + 4) = 2u << 4;
    REGISTER(adc + 8) = (1u << 23) | 1u;
    uint32_t start = ticks();
    while (((ticks() - start) & TICK_MASK) < 20u * TICKS_PER_US) {}
    uint32_t flags = 0, remaining = count, elapsed = 0;
    uint32_t status = OVERRUN;
    REGISTER(adc + 8) |= 1u << 3;
    if (wait_register(adc + 8, 1u << 3, 0, 1000)) {
        REGISTER(adc + 8) |= 1u << 2;
        if (wait_register(adc + 8, 1u << 2, 0, 1000) && !REGISTER(dma + 8)) {
            REGISTER(adc + 12) = sample_time << 21;
            REGISTER(adc + 0x34) = 17;
            for (uint32_t index = 0; index < count; ++index) store_sample(index, 0xffffu);
            REGISTER(dma + 4) = 15u;
            REGISTER(dma + 12) = count;
            REGISTER(dma + 16) = adc + 0x4c;
            REGISTER(dma + 20) = SAMPLE_BASE;
            REGISTER(dma + 8) = (1u << 10) | (1u << 8) | (1u << 7);
            REGISTER(dma + 8) |= 1u;
            REGISTER(adc + 8) = (1u << 23) | (1u << 20) | (4u << 17) | (1u << 8) | 1u;
            start = ticks();
            REGISTER(timer) = 1;
            do {
                flags = REGISTER(dma) & 15u;
                elapsed = (ticks() - start) & TICK_MASK;
            } while (!(flags & 10u) && elapsed < (count * period + 2 * period) * TICKS_PER_US && command->cancel != sequence);
            REGISTER(timer) = 0;
            REGISTER(adc + 8) = 0;
            REGISTER(dma + 8) &= ~1u;
            remaining = REGISTER(dma + 12);
            REGISTER(dma + 8) = 0;
            REGISTER(dma + 12) = 0;
            REGISTER(dma + 16) = 0;
            REGISTER(dma + 20) = 0;
            REGISTER(dma + 4) = 15u;
            status = command->cancel == sequence ? CANCELLED : (flags & 10u) == 2u && !remaining ? OK : OVERRUN;
        }
    }
    REGISTER(RCC + 12) |= adc_bit;
    REGISTER(RCC + 16) |= timer_bit;
    REGISTER(RCC + 12) &= ~adc_bit;
    REGISTER(RCC + 16) &= ~timer_bit;
    REGISTER(RCC + 20) = ahb;
    REGISTER(RCC + 24) = apb2;
    REGISTER(RCC + 28) = apb1;
    REGISTER(SAMPLE_BASE + 0x100) = flags;
    REGISTER(SAMPLE_BASE + 0x104) = remaining;
    REGISTER(SAMPLE_BASE + 0x108) = elapsed;
    return status;
}

#define ALU(name) __asm__ volatile("msr APSR_nzcvq, %4\n\t" name " %0, %2, %3\n\tmrs %1, APSR" \
                                   : "=&r"(result), "=r"(flags) : "r"(left), "r"(right), "r"(initial) : "cc")

static uint32_t cpu_alu(volatile command_t *command, uint32_t sequence, uint32_t operation, uint32_t count) {
    if (operation > 7 || !count || count > 128) return INVALID;
    for (uint32_t index = 0; index < count; ++index) {
        if (command->cancel == sequence) return CANCELLED;
        uint32_t left = REGISTER(PATTERN_BASE + 8 * index), right = REGISTER(PATTERN_BASE + 8 * index + 4);
        uint32_t initial = operation == 3 ? 0 : 1u << 29;
        uint32_t result, flags;
        switch (operation) {
            case 0: ALU("adds"); break;
            case 1: ALU("subs"); break;
            case 2: ALU("adcs"); break;
            case 3: ALU("sbcs"); break;
            case 4: ALU("lsls"); break;
            case 5: ALU("lsrs"); break;
            case 6: ALU("asrs"); break;
            default: ALU("rors"); break;
        }
        REGISTER(SAMPLE_BASE + 8 * index) = result;
        REGISTER(SAMPLE_BASE + 8 * index + 4) = flags & 0xf0000000u;
    }
    return OK;
}

static void execute(volatile command_t *command, uint32_t sequence) {
    uint32_t operation = command->operation;
    uint32_t mask = command->mask;
    uint32_t value = command->value;
    uint32_t hold_us = command->hold_us;
    uint32_t status = INVALID;
    command->started = ticks();
    if (command->cancel == sequence) {
        status = CANCELLED;
    } else if (operation == SNAPSHOT && !(mask | value | hold_us)) {
        status = OK;
    } else if (operation == LOCK_INPUTS && !(mask | value | hold_us)) {
        set_mode(GPIO_A, 0x7ffu, 4);
        set_mode(GPIO_B, 0x3c1u, 4);
        if (lock_port(GPIO_A, 0x7ffu) && lock_port(GPIO_B, 0x3c1u)) status = OK;
    } else if (operation == LOCK_ANALOG && !(mask | value | hold_us) &&
               !((REGISTER(GPIO_A + 24) | REGISTER(GPIO_B + 24)) & LOCK_KEY)) {
        set_mode(GPIO_A, 0xffu, 0);
        set_mode(GPIO_B, 1u, 0);
        if (REGISTER(GPIO_A) == 0 && !(REGISTER(GPIO_B) & 15u) &&
            lock_port(GPIO_A, 0x7ffu) && lock_port(GPIO_B, 0x3c1u)) status = OK;
    } else if (operation == LOCK_SERIAL && !(mask | value | hold_us) &&
               !((REGISTER(GPIO_A + 24) | REGISTER(GPIO_B + 24)) & LOCK_KEY)) {
        uint32_t pullups = (1u << 3) | (1u << 4) | (1u << 10);
        preload(GPIO_A, pullups, pullups);
        set_mode(GPIO_A, pullups, 8);
        if (lock_port(GPIO_A, 0x7ffu) && lock_port(GPIO_B, 0x3c1u)) status = OK;
    } else if (operation == ACQUIRE && inputs_locked() && !mask && value && value <= SAMPLE_MAX &&
               hold_us >= 15 && hold_us <= MAX_HOLD_US / value) {
        status = capture(command, sequence, value, hold_us * TICKS_PER_US);
    } else if (operation == EXTERNAL_IRQ && inputs_locked() && mask < 16 && value && value <= 3 &&
               hold_us && hold_us <= MAX_HOLD_US) {
        status = external_irq(command, sequence, mask, value, hold_us);
    } else if (operation == PWM && !(REGISTER(GPIO_A + 24) & LOCK_KEY) && !(REGISTER(GPIO_B + 24) & LOCK_KEY) &&
               mask >= 1 && mask <= 4 && (value & 0xffffu) >= 20 && (value >> 16) &&
               (value >> 16) < (value & 0xffffu) && hold_us <= MAX_HOLD_US && hold_us >= (value & 0xffffu) * 4) {
        status = timer_pwm(command, sequence, mask, value & 0xffffu, value >> 16, hold_us);
    } else if (operation == ADC_READ && mask <= 0x1ffu && value && value <= SAMPLE_MAX &&
               hold_us >= 100 && hold_us <= MAX_HOLD_US / value) {
        status = adc_read(command, sequence, mask, value, hold_us * TICKS_PER_US);
    } else if (operation == DMA_COPY) {
        status = dma_copy(mask, value, hold_us);
    } else if (operation == UART_IO && mask <= 0xffu) {
        status = uart_io(command, sequence, mask, value, hold_us);
    } else if (operation == SPI_RX && !value) {
        status = spi_receive(command, sequence, mask, hold_us);
    } else if (operation == ADC_TIMER_DMA) {
        status = timer_adc_dma(command, sequence, mask, value, hold_us);
    } else if (operation == CPU_ALU && !hold_us) {
        status = cpu_alu(command, sequence, mask, value);
    } else if (operation == DRIVE && !inputs_locked() && mask && mask <= 0xffffu && !(value & ~mask) &&
               hold_us && hold_us <= MAX_HOLD_US) {
        status = drive(command, sequence, mask, value, 1, hold_us * TICKS_PER_US);
    } else if (operation == PATTERNS && !inputs_locked() && mask && mask <= 0xffffu && value && value <= PATTERN_MAX &&
               hold_us >= MIN_DWELL_US && hold_us <= MAX_HOLD_US / value) {
        uint32_t combined = 0;
        for (uint32_t index = 0; index < value; ++index) combined |= REGISTER(PATTERN_BASE + 4 * index);
        if (!(combined & ~mask)) {
            status = drive(command, sequence, mask, REGISTER(PATTERN_BASE), value, hold_us * TICKS_PER_US);
        }
    }
    command->input_a = REGISTER(GPIO_A + 8);
    command->input_b = REGISTER(GPIO_B + 8);
    command->ended = ticks();
    command->status = status;
    publish();
    command->complete = sequence;
}

int main(void) {
    REGISTER(0x40021018u) |= (1u << 2) | (1u << 3);
    (void)REGISTER(0x40021018u);
    REGISTER(0x40010800u) = UINT32_C(0x44444444);
    REGISTER(0x40010804u) = (REGISTER(0x40010804u) & ~UINT32_C(0x00000fff)) | UINT32_C(0x00000444);
    REGISTER(0x40010c00u) = (REGISTER(0x40010c00u) & ~UINT32_C(0xff00000f)) | UINT32_C(0x44000004);
    REGISTER(0x40010c04u) = (REGISTER(0x40010c04u) & ~UINT32_C(0x000000ff)) | UINT32_C(0x00000044);

    REGISTER(SYSTICK + 4) = TICK_MASK;
    REGISTER(SYSTICK + 8) = 0;
    REGISTER(SYSTICK) = 5;
    runtime.magic = 0;
    runtime.version = 1;
    runtime.depth = QUEUE_DEPTH;
    runtime.command_bytes = sizeof(command_t);
    runtime.capabilities = (1u << SNAPSHOT) | (1u << DRIVE) | (1u << PATTERNS) |
                           (1u << LOCK_INPUTS) | (1u << ACQUIRE) | (1u << EXTERNAL_IRQ) | (1u << PWM) |
                           (1u << LOCK_ANALOG) | (1u << ADC_READ) | (1u << DMA_COPY) | (1u << LOCK_SERIAL) |
                           (1u << UART_IO) | (1u << SPI_RX) | (1u << ADC_TIMER_DMA) | (1u << CPU_ALU);
    runtime.reset_flags = REGISTER(0x40021024u);
    for (unsigned slot = 0; slot < QUEUE_DEPTH; ++slot) {
        volatile command_t *command = &runtime.commands[slot];
        command->request = command->operation = command->mask = command->value = 0;
        command->hold_us = command->cancel = command->complete = command->status = 0;
        command->started = command->ended = command->input_a = command->input_b = 0;
    }
    publish();
    runtime.magic = UINT32_C(0x43505254);
    for (unsigned index = 0; index < 6; ++index) mailbox[index] = 0;
    mailbox[1] = 1;
    __asm__ volatile("dmb" ::: "memory");
    mailbox[0] = UINT32_C(0x4350504f);
    for (;;) {
        if (watchdog_active) REGISTER(IWDG) = 0xaaaau;
        uint32_t request = mailbox[2];
        if (request != mailbox[3]) {
            mailbox[4] = REGISTER(0x40010808u);
            mailbox[5] = REGISTER(0x40010c08u);
            __asm__ volatile("dmb" ::: "memory");
            mailbox[3] = request;
        }
        for (unsigned slot = 0; slot < QUEUE_DEPTH; ++slot) {
            volatile command_t *command = &runtime.commands[slot];
            uint32_t sequence = command->request;
            if (sequence && sequence != command->complete) {
                publish();
                execute(command, sequence);
                break;
            }
        }
    }
}