#include "agent.h"

#ifndef SRAM_AGENT_TEST
#define MMIO_READ(address) (*(volatile uint32_t *)(uintptr_t)(address))
#define MMIO_WRITE(address, value) (*(volatile uint32_t *)(uintptr_t)(address) = (value))
#else
extern uint32_t f103_sram_agent_test_mmio_read(uint32_t address);
extern void f103_sram_agent_test_mmio_write(uint32_t address, uint32_t value);
#define MMIO_READ(address) f103_sram_agent_test_mmio_read(address)
#define MMIO_WRITE(address, value) f103_sram_agent_test_mmio_write((address), (value))
#endif

enum {
    RCC_BASE = 0x40021000u,
    RCC_CR = RCC_BASE,
    RCC_CFGR = RCC_BASE + 4u,
    RCC_APB1ENR = RCC_BASE + 28u,
    RCC_AHBENR = RCC_BASE + 20u,
    DMA1_BASE = 0x40020000u,
    DMA1_ISR = DMA1_BASE,
    DMA1_IFCR = DMA1_BASE + 4u,
    DMA1_CHANNEL1 = DMA1_BASE + 8u,
    DMA1_CHANNEL_STRIDE = 20u,
    TIM2_BASE = 0x40000000u,
    TIM2_CR1 = TIM2_BASE,
    TIM2_DIER = TIM2_BASE + 12u,
    TIM2_SR = TIM2_BASE + 16u,
    TIM2_EGR = TIM2_BASE + 20u,
    TIM2_CNT = TIM2_BASE + 36u,
    TIM2_PSC = TIM2_BASE + 40u,
    TIM2_ARR = TIM2_BASE + 44u,
    DEMCR_TRCENA = 1u << 24,
    DWT_CTRL_NOCYCCNT = 1u << 25,
    DWT_CTRL_CYCCNTENA = 1u,
    RCC_CR_HSIRDY = 1u << 1,
    RCC_CFGR_SWS_MASK = 3u << 2,
    RCC_CFGR_HPRE_MASK = 15u << 4,
    RCC_CFGR_PPRE1_MASK = 7u << 8,
    RCC_CFGR_PPRE2_MASK = 7u << 11,
    RCC_DMA1EN = 1u,
    RCC_TIM2EN = 1u,
    DMA_CCR_EN = 1u,
    DMA_CCR_MINC = 1u << 7,
    DMA_CCR_PINC = 1u << 6,
    DMA_CCR_MEM2MEM = 1u << 14,
    DMA_ISR_CHANNEL1_MASK = 15u,
    DMA_ISR_TCIF1 = 1u << 1,
    DMA_ISR_TEIF1 = 1u << 3,
    DMA_TIMEOUT_CYCLES = 100000u,
    TIMER_TIMEOUT_MARGIN_CYCLES = 2048u,
    TIMER_STABILITY_CYCLES = 32u,
    PRNG_VERSION = 1u,
    HCLK_HZ = 8000000u,
    RESIDENT_MAGIC = 0x52534d31u,
    RESIDENT_MAX_JOBS = 24u
};

#define CORE_DEMCR 0xe000edfcu
#define DWT_CTRL 0xe0001000u
#define DWT_CYCCNT 0xe0001004u

#define REGISTER(address) MMIO_READ(address)
#define WRITE_REGISTER(address, value) MMIO_WRITE((address), (value))

volatile f103_sram_agent_mailbox_t f103_sram_agent_mailbox
    __attribute__((section(".agent_result"), aligned(4), used));
volatile f103_sram_agent_work_t f103_sram_agent_work
    __attribute__((aligned(4), used));

typedef struct {
    uint32_t demcr;
    uint32_t ctrl;
    uint32_t cyccnt;
} dwt_saved_state_t;

typedef struct {
    uint32_t cr1;
    uint32_t dier;
    uint32_t sr;
    uint32_t cnt;
    uint32_t psc;
    uint32_t arr;
} tim2_saved_state_t;

static void data_barrier(void) {
#ifndef SRAM_AGENT_TEST
    __asm volatile("dmb" ::: "memory");
#else
    __asm volatile("" ::: "memory");
#endif
}

static uint32_t cycle_count(void) {
    return REGISTER(DWT_CYCCNT);
}

static uint32_t xorshift32(uint32_t value) {
    value ^= value << 13;
    value ^= value >> 17;
    value ^= value << 5;
    return value;
}

static uint32_t checksum_words(const volatile uint32_t *words, uint32_t count) {
    uint32_t checksum = 2166136261u;
    for (uint32_t index = 0; index < count; ++index) {
        uint32_t value = words[index];
        for (uint32_t shift = 0; shift < 32u; shift += 8u) {
            checksum ^= (value >> shift) & 0xffu;
            checksum *= 16777619u;
        }
    }
    return checksum;
}

static uint32_t checksum_word(uint32_t checksum, uint32_t value) {
    for (uint32_t shift = 0; shift < 32u; shift += 8u) {
        checksum ^= (value >> shift) & 0xffu;
        checksum *= 16777619u;
    }
    return checksum;
}

static uint32_t request_checksum(const volatile f103_sram_agent_mailbox_t *mailbox) {
    uint32_t checksum = 2166136261u;
    checksum = checksum_word(checksum, mailbox->abi_version);
    checksum = checksum_word(checksum, mailbox->mailbox_bytes);
    checksum = checksum_word(checksum, mailbox->request_sequence);
    checksum = checksum_word(checksum, mailbox->mode);
    checksum = checksum_word(checksum, mailbox->seed);
    checksum = checksum_word(checksum, mailbox->seed_mode);
    checksum = checksum_word(checksum, mailbox->case_count);
    for (uint32_t index = 0; index < F103_SRAM_AGENT_MAX_CASES; ++index) {
        checksum = checksum_word(checksum, mailbox->cases[index].item_count);
        checksum = checksum_word(checksum, mailbox->cases[index].repetitions);
    }
    return checksum;
}

static uint32_t result_checksum(const volatile f103_sram_agent_mailbox_t *mailbox) {
    uint32_t checksum = 2166136261u;
    checksum = checksum_word(checksum, mailbox->abi_version);
    checksum = checksum_word(checksum, mailbox->mailbox_bytes);
    checksum = checksum_word(checksum, mailbox->request_sequence);
    checksum = checksum_word(checksum, mailbox->state);
    checksum = checksum_word(checksum, mailbox->status);
    checksum = checksum_word(checksum, mailbox->mode);
    checksum = checksum_word(checksum, mailbox->seed);
    checksum = checksum_word(checksum, mailbox->seed_mode);
    checksum = checksum_word(checksum, mailbox->case_count);
    checksum = checksum_word(checksum, mailbox->hclk_hz);
    checksum = checksum_word(checksum, mailbox->prng_version);
    for (uint32_t index = 0; index < F103_SRAM_AGENT_MAX_CASES; ++index) {
        checksum = checksum_word(checksum, mailbox->cases[index].item_count);
        checksum = checksum_word(checksum, mailbox->cases[index].repetitions);
    }
    for (uint32_t index = 0; index < F103_SRAM_AGENT_MAX_CASES; ++index) {
        const volatile f103_sram_agent_result_t *result = &mailbox->results[index];
        checksum = checksum_word(checksum, result->effective_seed);
        checksum = checksum_word(checksum, result->item_count);
        checksum = checksum_word(checksum, result->repetitions);
        checksum = checksum_word(checksum, result->status);
        checksum = checksum_word(checksum, result->flags);
        checksum = checksum_word(checksum, result->measurement_overhead_cycles);
        checksum = checksum_word(checksum, result->primary_cycles);
        checksum = checksum_word(checksum, result->secondary_cycles);
        checksum = checksum_word(checksum, result->checksum_expected);
        checksum = checksum_word(checksum, result->checksum_forward);
        checksum = checksum_word(checksum, result->checksum_reverse);
        checksum = checksum_word(checksum, result->timer_ticks);
    }
    checksum = checksum_word(checksum, mailbox->reserved[1]);
    return checksum;
}

static uint32_t known_clock_tree(void) {
    uint32_t control = REGISTER(RCC_CR);
    uint32_t config = REGISTER(RCC_CFGR);
    return (control & RCC_CR_HSIRDY) != 0u &&
           (config & (RCC_CFGR_SWS_MASK | RCC_CFGR_HPRE_MASK |
                      RCC_CFGR_PPRE1_MASK | RCC_CFGR_PPRE2_MASK)) == 0u;
}

static int dwt_start(dwt_saved_state_t *saved) {
    saved->demcr = REGISTER(CORE_DEMCR);
    saved->ctrl = REGISTER(DWT_CTRL);
    saved->cyccnt = REGISTER(DWT_CYCCNT);
    WRITE_REGISTER(CORE_DEMCR, saved->demcr | DEMCR_TRCENA);
    if ((saved->ctrl & DWT_CTRL_NOCYCCNT) != 0u) {
        WRITE_REGISTER(CORE_DEMCR, saved->demcr);
        return 0;
    }
    WRITE_REGISTER(DWT_CYCCNT, 0u);
    WRITE_REGISTER(DWT_CTRL, saved->ctrl | DWT_CTRL_CYCCNTENA);
    if ((REGISTER(DWT_CTRL) & DWT_CTRL_CYCCNTENA) == 0u) {
        WRITE_REGISTER(DWT_CTRL, saved->ctrl);
        WRITE_REGISTER(DWT_CYCCNT, saved->cyccnt);
        WRITE_REGISTER(CORE_DEMCR, saved->demcr);
        return 0;
    }
    return 1;
}

static void dwt_restore(const dwt_saved_state_t *saved) {
    WRITE_REGISTER(DWT_CTRL, saved->ctrl);
    WRITE_REGISTER(DWT_CYCCNT, saved->cyccnt);
    WRITE_REGISTER(CORE_DEMCR, saved->demcr);
}

static uint32_t measure_read_overhead(void) {
    uint32_t minimum = 0xffffffffu;
    for (uint32_t sample = 0; sample < 16u; ++sample) {
        data_barrier();
        uint32_t start = cycle_count();
        data_barrier();
        uint32_t end = cycle_count();
        uint32_t elapsed = end - start;
        if (elapsed < minimum) minimum = elapsed;
    }
    return minimum;
}

static uint32_t validate_mailbox(const volatile f103_sram_agent_mailbox_t *mailbox) {
    if (mailbox->completion_magic != 0u ||
        mailbox->abi_version != F103_SRAM_AGENT_ABI_VERSION ||
        mailbox->mailbox_bytes != F103_SRAM_AGENT_MAILBOX_BYTES) {
        return F103_SRAM_AGENT_STATUS_BAD_ABI;
    }
    if (mailbox->request_sequence == 0u || mailbox->case_count == 0u ||
        mailbox->case_count > F103_SRAM_AGENT_MAX_CASES) {
        return F103_SRAM_AGENT_STATUS_INVALID_CONFIG;
    }
    if (mailbox->reserved[0] == RESIDENT_MAGIC) {
        if (mailbox->reserved[1] != request_checksum(mailbox) || mailbox->reserved[2] != 0u ||
            mailbox->request_sequence != mailbox->reserved[3] + 1u) {
            return F103_SRAM_AGENT_STATUS_INVALID_CONFIG;
        }
    } else {
        for (uint32_t index = 0; index < 4u; ++index) {
            if (mailbox->reserved[index] != 0u) return F103_SRAM_AGENT_STATUS_INVALID_CONFIG;
        }
    }
    for (uint32_t index = mailbox->case_count; index < F103_SRAM_AGENT_MAX_CASES; ++index) {
        if (mailbox->cases[index].item_count != 0u || mailbox->cases[index].repetitions != 0u) {
            return F103_SRAM_AGENT_STATUS_INVALID_CONFIG;
        }
    }
#ifdef SRAM_AGENT_WITH_CHAIN
    if (mailbox->mode == F103_SRAM_AGENT_MODE_INTERNAL_CHAIN || mailbox->mode == F103_SRAM_AGENT_MODE_DWT_PAIR) {
        if (mailbox->seed != 0u || mailbox->seed_mode != 0u) return F103_SRAM_AGENT_STATUS_INVALID_CONFIG;
        for (uint32_t index = 0; index < mailbox->case_count; ++index) {
            uint32_t items = mailbox->cases[index].item_count;
            uint32_t packed = mailbox->cases[index].repetitions;
            if (mailbox->mode == F103_SRAM_AGENT_MODE_INTERNAL_CHAIN) {
                if (items < 8u || items > F103_SRAM_AGENT_MAX_TIMER_TICKS || packed > 0x7ffu) {
                    return F103_SRAM_AGENT_STATUS_INVALID_CONFIG;
                }
            } else if (packed != 1u || (items != 0u && items != 8u && items != 16u && items != 32u)) {
                return F103_SRAM_AGENT_STATUS_INVALID_CONFIG;
            }
        }
        return F103_SRAM_AGENT_STATUS_OK;
    }
#endif
    if (mailbox->mode == F103_SRAM_AGENT_MODE_DMA_PAIR) {
        if (mailbox->seed == 0u || mailbox->seed_mode > F103_SRAM_AGENT_SEED_ROTATING) {
            return F103_SRAM_AGENT_STATUS_INVALID_CONFIG;
        }
        for (uint32_t index = 0; index < mailbox->case_count; ++index) {
            uint32_t words = mailbox->cases[index].item_count;
            uint32_t repetitions = mailbox->cases[index].repetitions;
            if (words == 0u || words > F103_SRAM_AGENT_MAX_WORDS ||
                repetitions == 0u || repetitions > F103_SRAM_AGENT_MAX_REPETITIONS) {
                return F103_SRAM_AGENT_STATUS_INVALID_CONFIG;
            }
        }
        return F103_SRAM_AGENT_STATUS_OK;
    }
    if (mailbox->mode == F103_SRAM_AGENT_MODE_TIM2_START_STOP) {
        if (mailbox->seed != 0u || mailbox->seed_mode != F103_SRAM_AGENT_SEED_FIXED) {
            return F103_SRAM_AGENT_STATUS_INVALID_CONFIG;
        }
        for (uint32_t index = 0; index < mailbox->case_count; ++index) {
            uint32_t ticks = mailbox->cases[index].item_count;
            uint32_t repetitions = mailbox->cases[index].repetitions;
            if (ticks < 8u || ticks > F103_SRAM_AGENT_MAX_TIMER_TICKS ||
                repetitions == 0u || repetitions > F103_SRAM_AGENT_MAX_REPETITIONS) {
                return F103_SRAM_AGENT_STATUS_INVALID_CONFIG;
            }
        }
        return F103_SRAM_AGENT_STATUS_OK;
    }
    return F103_SRAM_AGENT_STATUS_INVALID_CONFIG;
}

static void clear_result(volatile f103_sram_agent_result_t *result) {
    result->effective_seed = 0u;
    result->item_count = 0u;
    result->repetitions = 0u;
    result->status = F103_SRAM_AGENT_STATUS_NOT_RUN;
    result->flags = 0u;
    result->measurement_overhead_cycles = 0u;
    result->primary_cycles = 0u;
    result->secondary_cycles = 0u;
    result->checksum_expected = 0u;
    result->checksum_forward = 0u;
    result->checksum_reverse = 0u;
    result->timer_ticks = 0u;
}

static void expand_case_parameters(volatile f103_sram_agent_mailbox_t *mailbox) {
    uint32_t seed_cursor = mailbox->seed;
    for (uint32_t index = 0; index < F103_SRAM_AGENT_MAX_CASES; ++index) {
        volatile f103_sram_agent_result_t *result = &mailbox->results[index];
        clear_result(result);
        if (index >= mailbox->case_count) continue;
        result->item_count = mailbox->cases[index].item_count;
        result->repetitions = mailbox->cases[index].repetitions;
        if (mailbox->mode == F103_SRAM_AGENT_MODE_DMA_PAIR) {
            result->effective_seed = mailbox->seed_mode == F103_SRAM_AGENT_SEED_FIXED ?
                mailbox->seed : seed_cursor;
            if (mailbox->seed_mode == F103_SRAM_AGENT_SEED_ROTATING) {
                seed_cursor = xorshift32(seed_cursor);
            }
        }
    }
    mailbox->prng_version = mailbox->mode == F103_SRAM_AGENT_MODE_DMA_PAIR ? PRNG_VERSION : 0u;
}

static void set_unstarted_status(volatile f103_sram_agent_mailbox_t *mailbox,
                                 uint32_t status) {
    for (uint32_t index = 0; index < mailbox->case_count; ++index) {
        if (mailbox->results[index].status == F103_SRAM_AGENT_STATUS_NOT_RUN) {
            mailbox->results[index].status = status;
        }
    }
}

static void initialize_guards(uint32_t words, uint32_t case_index) {
    uint32_t salt = case_index * 0x01010101u;
    f103_sram_agent_work.source.guard_before = 0xa53c91e7u ^ salt;
    f103_sram_agent_work.source.guard_at_count = 0x73c5a19bu ^ salt;
    f103_sram_agent_work.source.guard_after_capacity = 0xc36d28f1u ^ salt;
    f103_sram_agent_work.destination.guard_before = 0x5ac36e18u ^ salt;
    f103_sram_agent_work.destination.guard_at_count = 0x8c3a5e64u ^ salt;
    f103_sram_agent_work.destination.guard_after_capacity = 0x3c92d70eu ^ salt;
    f103_sram_agent_work.source.words[words] = f103_sram_agent_work.source.guard_at_count;
    f103_sram_agent_work.destination.words[words] = f103_sram_agent_work.destination.guard_at_count;
}

static int guards_valid(uint32_t words, uint32_t case_index) {
    uint32_t salt = case_index * 0x01010101u;
    return f103_sram_agent_work.source.guard_before == (0xa53c91e7u ^ salt) &&
           f103_sram_agent_work.source.words[words] == (0x73c5a19bu ^ salt) &&
           f103_sram_agent_work.source.guard_after_capacity == (0xc36d28f1u ^ salt) &&
           f103_sram_agent_work.destination.guard_before == (0x5ac36e18u ^ salt) &&
           f103_sram_agent_work.destination.words[words] == (0x8c3a5e64u ^ salt) &&
           f103_sram_agent_work.destination.guard_after_capacity == (0x3c92d70eu ^ salt);
}

static void fill_source(uint32_t seed, uint32_t words) {
    uint32_t state = seed;
    for (uint32_t index = 0; index < words; ++index) {
        state = xorshift32(state);
        f103_sram_agent_work.source.words[index] = state;
        f103_sram_agent_work.destination.words[index] = 0xdeadc0deu;
    }
}

static uint32_t source_address(void) {
#ifdef SRAM_AGENT_TEST
    return F103_SRAM_AGENT_TEST_WORK_ADDRESS + (uint32_t)offsetof(f103_sram_agent_work_t, source) +
           (uint32_t)offsetof(f103_sram_agent_buffer_t, words);
#else
    return (uint32_t)(uintptr_t)&f103_sram_agent_work.source.words[0];
#endif
}

static uint32_t destination_address(void) {
#ifdef SRAM_AGENT_TEST
    return F103_SRAM_AGENT_TEST_WORK_ADDRESS + (uint32_t)offsetof(f103_sram_agent_work_t, destination) +
           (uint32_t)offsetof(f103_sram_agent_buffer_t, words);
#else
    return (uint32_t)(uintptr_t)&f103_sram_agent_work.destination.words[0];
#endif
}

static uint32_t dma_transfer(uint32_t source, uint32_t destination, uint32_t words,
                             uint32_t *elapsed_cycles) {
    uint32_t channel = DMA1_CHANNEL1;
    uint32_t ccr = DMA_CCR_MEM2MEM | DMA_CCR_PINC | DMA_CCR_MINC | (2u << 10) | (2u << 8) | (3u << 12);
    WRITE_REGISTER(channel, 0u);
    WRITE_REGISTER(DMA1_IFCR, DMA_ISR_CHANNEL1_MASK);
    WRITE_REGISTER(channel + 4u, words);
    WRITE_REGISTER(channel + 8u, source);
    WRITE_REGISTER(channel + 12u, destination);
    data_barrier();
    uint32_t start = cycle_count();
    WRITE_REGISTER(channel, ccr | DMA_CCR_EN);
    uint32_t flags = 0u;
    uint32_t timed_out = 0u;
    while ((flags & (DMA_ISR_TCIF1 | DMA_ISR_TEIF1)) == 0u) {
        flags = REGISTER(DMA1_ISR) & DMA_ISR_CHANNEL1_MASK;
        if ((uint32_t)(cycle_count() - start) >= DMA_TIMEOUT_CYCLES) {
            timed_out = 1u;
            break;
        }
    }
    uint32_t finish = cycle_count();
    *elapsed_cycles = finish - start;
    WRITE_REGISTER(channel, 0u);
    uint32_t remaining = REGISTER(channel + 4u);
    WRITE_REGISTER(DMA1_IFCR, DMA_ISR_CHANNEL1_MASK);
    if ((flags & DMA_ISR_TEIF1) != 0u) return F103_SRAM_AGENT_STATUS_DMA_ERROR;
    if (timed_out != 0u || (flags & DMA_ISR_TCIF1) == 0u || remaining != 0u) {
        return F103_SRAM_AGENT_STATUS_DMA_TIMEOUT;
    }
    return F103_SRAM_AGENT_STATUS_OK;
}

static uint32_t claim_dma_clock(uint32_t *saved_ahbenr) {
    *saved_ahbenr = REGISTER(RCC_AHBENR);
    if ((*saved_ahbenr & RCC_DMA1EN) != 0u) return F103_SRAM_AGENT_STATUS_RESOURCE_BUSY;
    for (uint32_t index = 0; index < 7u; ++index) {
        uint32_t ccr = REGISTER(DMA1_CHANNEL1 + DMA1_CHANNEL_STRIDE * index);
        if ((ccr & DMA_CCR_EN) != 0u) return F103_SRAM_AGENT_STATUS_RESOURCE_BUSY;
    }
    if ((REGISTER(DMA1_ISR) & DMA_ISR_CHANNEL1_MASK) != 0u ||
        REGISTER(DMA1_CHANNEL1) != 0u || REGISTER(DMA1_CHANNEL1 + 4u) != 0u ||
        REGISTER(DMA1_CHANNEL1 + 8u) != 0u || REGISTER(DMA1_CHANNEL1 + 12u) != 0u) {
        return F103_SRAM_AGENT_STATUS_RESOURCE_BUSY;
    }
    WRITE_REGISTER(RCC_AHBENR, *saved_ahbenr | RCC_DMA1EN);
    (void)REGISTER(RCC_AHBENR);
    return F103_SRAM_AGENT_STATUS_OK;
}

static void release_dma_clock(uint32_t saved_ahbenr) {
    WRITE_REGISTER(DMA1_CHANNEL1, 0u);
    WRITE_REGISTER(DMA1_CHANNEL1 + 4u, 0u);
    WRITE_REGISTER(DMA1_CHANNEL1 + 8u, 0u);
    WRITE_REGISTER(DMA1_CHANNEL1 + 12u, 0u);
    WRITE_REGISTER(DMA1_IFCR, DMA_ISR_CHANNEL1_MASK);
    WRITE_REGISTER(RCC_AHBENR, saved_ahbenr);
}

static uint32_t run_dma_case(volatile f103_sram_agent_result_t *result,
                             uint32_t case_index, uint32_t seed, uint32_t words,
                             uint32_t repetitions, uint32_t overhead) {
    (void)case_index;
    result->effective_seed = seed;
    result->item_count = words;
    result->repetitions = repetitions;
    result->measurement_overhead_cycles = overhead;
    initialize_guards(words, case_index);
    fill_source(seed, words);
    data_barrier();
    uint32_t expected = checksum_words(f103_sram_agent_work.source.words, words);
    result->checksum_expected = expected;

    uint32_t status = F103_SRAM_AGENT_STATUS_OK;
    for (uint32_t repetition = 0; repetition < repetitions; ++repetition) {
        uint32_t elapsed = 0u;
        status = dma_transfer(source_address(), destination_address(), words, &elapsed);
        result->primary_cycles += elapsed;
        if (status != F103_SRAM_AGENT_STATUS_OK) break;
        result->flags |= F103_SRAM_AGENT_RESULT_FORWARD_COMPLETE;
        data_barrier();
        result->checksum_forward = checksum_words(f103_sram_agent_work.destination.words, words);
        if (result->checksum_forward != expected) {
            status = F103_SRAM_AGENT_STATUS_DATA_MISMATCH;
            break;
        }
        if (!guards_valid(words, case_index)) {
            status = F103_SRAM_AGENT_STATUS_GUARD_CORRUPT;
            break;
        }

        elapsed = 0u;
        status = dma_transfer(destination_address(), source_address(), words, &elapsed);
        result->secondary_cycles += elapsed;
        if (status != F103_SRAM_AGENT_STATUS_OK) break;
        result->flags |= F103_SRAM_AGENT_RESULT_REVERSE_COMPLETE;
        data_barrier();
        result->checksum_reverse = checksum_words(f103_sram_agent_work.source.words, words);
        if (result->checksum_reverse != expected) {
            status = F103_SRAM_AGENT_STATUS_DATA_MISMATCH;
            break;
        }
        if (!guards_valid(words, case_index)) {
            status = F103_SRAM_AGENT_STATUS_GUARD_CORRUPT;
            break;
        }
    }
    if (status == F103_SRAM_AGENT_STATUS_OK) {
        result->flags |= F103_SRAM_AGENT_RESULT_DATA_VERIFIED | F103_SRAM_AGENT_RESULT_GUARDS_VERIFIED;
    }
    result->status = status;
    return status;
}

static uint32_t prepare_tim2(tim2_saved_state_t *saved, uint32_t *saved_apb1enr) {
    *saved_apb1enr = REGISTER(RCC_APB1ENR);
    if ((*saved_apb1enr & RCC_TIM2EN) != 0u) return F103_SRAM_AGENT_STATUS_RESOURCE_BUSY;
    WRITE_REGISTER(RCC_APB1ENR, *saved_apb1enr | RCC_TIM2EN);
    (void)REGISTER(RCC_APB1ENR);
    saved->cr1 = REGISTER(TIM2_CR1);
    saved->dier = REGISTER(TIM2_DIER);
    saved->sr = REGISTER(TIM2_SR);
    saved->cnt = REGISTER(TIM2_CNT);
    saved->psc = REGISTER(TIM2_PSC);
    saved->arr = REGISTER(TIM2_ARR);
    return F103_SRAM_AGENT_STATUS_OK;
}

static void restore_tim2(const tim2_saved_state_t *saved, uint32_t saved_apb1enr) {
    WRITE_REGISTER(TIM2_CR1, 0u);
    WRITE_REGISTER(TIM2_DIER, 0u);
    WRITE_REGISTER(TIM2_PSC, saved->psc);
    WRITE_REGISTER(TIM2_ARR, saved->arr);
    WRITE_REGISTER(TIM2_CNT, saved->cnt);
    WRITE_REGISTER(TIM2_SR, saved->sr);
    WRITE_REGISTER(TIM2_DIER, saved->dier);
    WRITE_REGISTER(TIM2_CR1, saved->cr1);
    WRITE_REGISTER(RCC_APB1ENR, saved_apb1enr);
}

static uint32_t run_timer_case(volatile f103_sram_agent_result_t *result,
                               uint32_t target_ticks,
                               uint32_t repetitions, uint32_t overhead) {
    result->item_count = target_ticks;
    result->repetitions = repetitions;
    result->measurement_overhead_cycles = overhead;
    tim2_saved_state_t saved;
    uint32_t saved_apb1enr = 0u;
    uint32_t status = prepare_tim2(&saved, &saved_apb1enr);
    if (status != F103_SRAM_AGENT_STATUS_OK) {
        result->status = status;
        return status;
    }

    WRITE_REGISTER(TIM2_CR1, 0u);
    WRITE_REGISTER(TIM2_DIER, 0u);
    WRITE_REGISTER(TIM2_SR, 0u);
    WRITE_REGISTER(TIM2_PSC, 0u);
    WRITE_REGISTER(TIM2_ARR, 0xffffu);
    WRITE_REGISTER(TIM2_EGR, 1u);
    WRITE_REGISTER(TIM2_CNT, 0u);
    uint32_t setup_status = F103_SRAM_AGENT_STATUS_OK;
    for (uint32_t repetition = 0; repetition < repetitions; ++repetition) {
        WRITE_REGISTER(TIM2_CNT, 0u);
        uint32_t start = cycle_count();
        WRITE_REGISTER(TIM2_CR1, 1u);
        uint32_t finish = cycle_count();
        result->primary_cycles += finish - start;
        if ((REGISTER(TIM2_CR1) & 1u) == 0u) {
            setup_status = F103_SRAM_AGENT_STATUS_TIMER_ERROR;
            break;
        }
        result->flags |= F103_SRAM_AGENT_RESULT_TIMER_STARTED;

        uint32_t wait_start = cycle_count();
        while (REGISTER(TIM2_CNT) < target_ticks) {
            if ((uint32_t)(cycle_count() - wait_start) >=
                target_ticks + TIMER_TIMEOUT_MARGIN_CYCLES) {
                setup_status = F103_SRAM_AGENT_STATUS_TIMER_TIMEOUT;
                break;
            }
        }
        if (setup_status != F103_SRAM_AGENT_STATUS_OK) break;

        start = cycle_count();
        WRITE_REGISTER(TIM2_CR1, 0u);
        finish = cycle_count();
        result->secondary_cycles += finish - start;
        result->flags |= F103_SRAM_AGENT_RESULT_TIMER_STOPPED;
        uint32_t stopped_count = REGISTER(TIM2_CNT);
        result->timer_ticks += stopped_count;
        if (stopped_count >= target_ticks) result->flags |= F103_SRAM_AGENT_RESULT_TIMER_ADVANCED;
        uint32_t stable_start = cycle_count();
        while ((uint32_t)(cycle_count() - stable_start) < TIMER_STABILITY_CYCLES) {}
        if (REGISTER(TIM2_CNT) == stopped_count && (REGISTER(TIM2_CR1) & 1u) == 0u) {
            result->flags |= F103_SRAM_AGENT_RESULT_TIMER_STABLE;
        } else {
            setup_status = F103_SRAM_AGENT_STATUS_TIMER_ERROR;
            break;
        }
        if (stopped_count < target_ticks) {
            setup_status = F103_SRAM_AGENT_STATUS_TIMER_ERROR;
            break;
        }
    }
    restore_tim2(&saved, saved_apb1enr);
    if (setup_status == F103_SRAM_AGENT_STATUS_OK &&
        (result->flags & (F103_SRAM_AGENT_RESULT_TIMER_STARTED |
                          F103_SRAM_AGENT_RESULT_TIMER_STOPPED |
                          F103_SRAM_AGENT_RESULT_TIMER_ADVANCED |
                          F103_SRAM_AGENT_RESULT_TIMER_STABLE)) !=
        (F103_SRAM_AGENT_RESULT_TIMER_STARTED | F103_SRAM_AGENT_RESULT_TIMER_STOPPED |
         F103_SRAM_AGENT_RESULT_TIMER_ADVANCED | F103_SRAM_AGENT_RESULT_TIMER_STABLE)) {
        setup_status = F103_SRAM_AGENT_STATUS_TIMER_ERROR;
    }
    result->status = setup_status;
    return setup_status;
}

static uint32_t work_layout_valid(void) {
#ifdef SRAM_AGENT_TEST
    return 1u;
#else
    uintptr_t work_start = (uintptr_t)&f103_sram_agent_work;
    uintptr_t work_end = work_start + sizeof(f103_sram_agent_work);
    return (uintptr_t)&f103_sram_agent_mailbox == F103_SRAM_AGENT_MAILBOX_ADDRESS &&
           work_start >= 0x20000400u && work_end <= F103_SRAM_AGENT_MAILBOX_ADDRESS;
#endif
}

static void publish_completion(volatile f103_sram_agent_mailbox_t *mailbox,
                               uint32_t status) {
    mailbox->status = status;
    mailbox->state = status == F103_SRAM_AGENT_STATUS_OK ?
        F103_SRAM_AGENT_STATE_COMPLETE : F103_SRAM_AGENT_STATE_FAILED;
    if (mailbox->reserved[0] == RESIDENT_MAGIC) {
        mailbox->reserved[3] = mailbox->request_sequence;
        mailbox->reserved[2] = result_checksum(mailbox);
    }
    data_barrier();
    mailbox->completion_magic = F103_SRAM_AGENT_COMPLETION_MAGIC;
}

#ifdef SRAM_AGENT_WITH_CHAIN
static uint32_t run_chain_mailbox_case(volatile f103_sram_agent_result_t *row, uint32_t period, uint32_t packed) {
    const f103_sram_agent_chain_case_t request = {
        .timer_prescaler = packed & 7u, .timer_period_ticks = period,
        .conversion_count = (packed >> 3u) & 15u, .sample_time_code = (packed >> 7u) & 7u,
        .enable_dwt = (packed >> 10u) & 1u
    };
    f103_sram_agent_chain_result_t result;
    row->status = f103_sram_agent_run_internal_chain(&request, &result);
    row->flags = result.flags;
    row->effective_seed = result.dma_flags;
    row->item_count = result.transferred_count;
    row->repetitions = result.irq_count;
    row->measurement_overhead_cycles = result.dwt_read_overhead_cycles;
    row->primary_cycles = result.timer_start_to_first_irq_cycles;
    row->secondary_cycles = result.timer_start_to_completion_cycles;
    row->checksum_expected = result.samples[0] | ((uint32_t)result.samples[1] << 16u);
    row->checksum_forward = result.samples[2] | ((uint32_t)result.samples[3] << 16u);
    row->checksum_reverse = result.samples[4] | ((uint32_t)result.samples[5] << 16u);
    row->timer_ticks = result.samples[6] | ((uint32_t)result.samples[7] << 16u);
    return row->status;
}

static uint32_t run_dwt_mailbox_case(volatile f103_sram_agent_result_t *row, uint32_t length) {
    f103_sram_agent_dwt_pair_result_t result;
    row->status = f103_sram_agent_run_dwt_instruction_pair_length(length, &result);
    row->flags = result.flags;
    row->item_count = length;
    row->measurement_overhead_cycles = result.dwt_read_overhead_cycles;
    row->primary_cycles = result.nop_cycles;
    row->secondary_cycles = result.alu_cycles;
    row->checksum_expected = result.nop_result;
    row->checksum_forward = result.alu_result;
    row->checksum_reverse = MMIO_READ(RCC_CR);
    row->timer_ticks = f103_sram_agent_read_reset_flags();
    return row->status;
}
#endif

uint32_t f103_sram_agent_execute(volatile f103_sram_agent_mailbox_t *mailbox) {
    mailbox->hclk_hz = 0u;
    uint32_t status = validate_mailbox(mailbox);
    if (status != F103_SRAM_AGENT_STATUS_OK) {
        publish_completion(mailbox, status);
        return status;
    }
    expand_case_parameters(mailbox);
    if (!work_layout_valid()) {
        set_unstarted_status(mailbox, F103_SRAM_AGENT_STATUS_LAYOUT_MISMATCH);
        publish_completion(mailbox, F103_SRAM_AGENT_STATUS_LAYOUT_MISMATCH);
        return F103_SRAM_AGENT_STATUS_LAYOUT_MISMATCH;
    }
    if (!known_clock_tree()) {
        set_unstarted_status(mailbox, F103_SRAM_AGENT_STATUS_CLOCK_UNKNOWN);
        publish_completion(mailbox, F103_SRAM_AGENT_STATUS_CLOCK_UNKNOWN);
        return F103_SRAM_AGENT_STATUS_CLOCK_UNKNOWN;
    }
    mailbox->hclk_hz = HCLK_HZ;
    mailbox->state = F103_SRAM_AGENT_STATE_RUNNING;
    mailbox->status = F103_SRAM_AGENT_STATUS_OK;
    data_barrier();

#ifdef SRAM_AGENT_WITH_CHAIN
    if (mailbox->mode == F103_SRAM_AGENT_MODE_INTERNAL_CHAIN || mailbox->mode == F103_SRAM_AGENT_MODE_DWT_PAIR) {
        for (uint32_t index = 0; index < mailbox->case_count; ++index) {
            status = mailbox->mode == F103_SRAM_AGENT_MODE_INTERNAL_CHAIN ?
                run_chain_mailbox_case(&mailbox->results[index], mailbox->cases[index].item_count,
                                       mailbox->cases[index].repetitions) :
                run_dwt_mailbox_case(&mailbox->results[index], mailbox->cases[index].item_count);
            if (status != F103_SRAM_AGENT_STATUS_OK) break;
        }
        publish_completion(mailbox, status);
        return status;
    }
#endif
    dwt_saved_state_t saved_dwt;
    if (!dwt_start(&saved_dwt)) {
        set_unstarted_status(mailbox, F103_SRAM_AGENT_STATUS_DWT_UNAVAILABLE);
        publish_completion(mailbox, F103_SRAM_AGENT_STATUS_DWT_UNAVAILABLE);
        return F103_SRAM_AGENT_STATUS_DWT_UNAVAILABLE;
    }
    uint32_t overhead = measure_read_overhead();
    if (mailbox->mode == F103_SRAM_AGENT_MODE_DMA_PAIR) {
        uint32_t saved_ahbenr = 0u;
        status = claim_dma_clock(&saved_ahbenr);
        if (status == F103_SRAM_AGENT_STATUS_OK) {
            for (uint32_t index = 0; index < mailbox->case_count; ++index) {
                uint32_t seed = mailbox->results[index].effective_seed;
                status = run_dma_case(&mailbox->results[index], index, seed,
                                      mailbox->cases[index].item_count,
                                      mailbox->cases[index].repetitions, overhead);
                if (status != F103_SRAM_AGENT_STATUS_OK) break;
            }
            release_dma_clock(saved_ahbenr);
        } else {
            set_unstarted_status(mailbox, status);
        }
    } else {
        for (uint32_t index = 0; index < mailbox->case_count; ++index) {
            status = run_timer_case(&mailbox->results[index],
                                    mailbox->cases[index].item_count,
                                    mailbox->cases[index].repetitions, overhead);
            if (status != F103_SRAM_AGENT_STATUS_OK) break;
        }
    }
    dwt_restore(&saved_dwt);
    publish_completion(mailbox, status);
    return status;
}

#ifndef SRAM_AGENT_TEST
_Static_assert(sizeof(uintptr_t) == 4u, "Cortex-M vectors require 32-bit pointers");

extern uint32_t _agent_stack_top;
void Agent_Reset_Handler(void);

static void run_resident_session(volatile f103_sram_agent_mailbox_t *mailbox) {
    uint32_t completed_jobs = 0u;
    uint32_t completed_sequence = mailbox->reserved[3];
    while (completed_jobs < RESIDENT_MAX_JOBS) {
        if (mailbox->reserved[0] != RESIDENT_MAGIC) break;
        uint32_t request_sequence = mailbox->request_sequence;
        if (mailbox->completion_magic == 0u && request_sequence != completed_sequence) {
            (void)f103_sram_agent_execute(mailbox);
            completed_sequence = mailbox->reserved[3];
            ++completed_jobs;
        } else {
            data_barrier();
        }
    }
    __asm volatile("bkpt #0" ::: "memory");
    for (;;) __asm volatile("nop");
}

__attribute__((section(".isr_vector"), used))
static const uintptr_t vectors[] = {
    (uintptr_t)&_agent_stack_top,
    (uintptr_t)Agent_Reset_Handler,
#ifdef SRAM_AGENT_WITH_CHAIN
    [F103_SRAM_AGENT_DMA1_CHANNEL1_VECTOR_INDEX] = (uintptr_t)DMA1_Channel1_IRQHandler
#endif
};

void Agent_Reset_Handler(void) {
    __asm volatile("cpsid i" ::: "memory");
    if (f103_sram_agent_mailbox.reserved[0] == RESIDENT_MAGIC) {
        run_resident_session(&f103_sram_agent_mailbox);
    }
    (void)f103_sram_agent_execute(&f103_sram_agent_mailbox);
    for (;;) __asm volatile("nop");
}
#endif