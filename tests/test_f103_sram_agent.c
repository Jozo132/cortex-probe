#include "../targets/stm32f103c8/sram-agent/agent.h"

#include <assert.h>
#include <stdio.h>
#include <string.h>

enum {
    RCC_CR = 0x40021000u,
    RCC_CFGR = 0x40021004u,
    RCC_APB1ENR = 0x4002101cu,
    RCC_AHBENR = 0x40021014u,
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
    RESIDENT_MAGIC = 0x52534d31u,
    TEST_REGISTER_COUNT = 64u
};

#define DWT_CTRL 0xe0001000u
#define DWT_CYCCNT 0xe0001004u
#define CORE_DEMCR 0xe000edfcu

static struct {
    uint32_t address[TEST_REGISTER_COUNT];
    uint32_t value[TEST_REGISTER_COUNT];
    uint32_t dwt_ctrl;
    uint32_t demcr;
    uint32_t cycles;
    uint32_t timer_last_cycle;
    uint32_t timer_counter;
    uint32_t dma_transfer_count;
} fake;

static uint32_t *register_value(uint32_t address) {
    for (uint32_t index = 0; index < TEST_REGISTER_COUNT; ++index) {
        if (fake.address[index] == address) return &fake.value[index];
        if (fake.address[index] == 0u) {
            fake.address[index] = address;
            return &fake.value[index];
        }
    }
    assert(!"fake register table full");
    return 0;
}

static void advance_timer(void) {
    uint32_t elapsed = fake.cycles - fake.timer_last_cycle;
    if ((*register_value(TIM2_CR1) & 1u) != 0u) {
        fake.timer_counter += elapsed;
        if (fake.timer_counter > *register_value(TIM2_ARR)) {
            fake.timer_counter %= *register_value(TIM2_ARR) + 1u;
        }
    }
    fake.timer_last_cycle = fake.cycles;
}

static void simulate_dma(void) {
    uint32_t *source_address = register_value(DMA1_CHANNEL1 + 8u);
    uint32_t *destination_address = register_value(DMA1_CHANNEL1 + 12u);
    uint32_t *count_address = register_value(DMA1_CHANNEL1 + 4u);
    uint32_t source = *source_address;
    uint32_t destination = *destination_address;
    uint32_t count = *count_address;
    uint32_t source_base = F103_SRAM_AGENT_TEST_WORK_ADDRESS +
        (uint32_t)offsetof(f103_sram_agent_work_t, source) +
        (uint32_t)offsetof(f103_sram_agent_buffer_t, words);
    uint32_t destination_base = F103_SRAM_AGENT_TEST_WORK_ADDRESS +
        (uint32_t)offsetof(f103_sram_agent_work_t, destination) +
        (uint32_t)offsetof(f103_sram_agent_buffer_t, words);
    volatile uint32_t *source_words;
    volatile uint32_t *destination_words;
    if (source == source_base && destination == destination_base) {
        source_words = f103_sram_agent_work.source.words;
        destination_words = f103_sram_agent_work.destination.words;
    } else {
        assert(source == destination_base && destination == source_base);
        source_words = f103_sram_agent_work.destination.words;
        destination_words = f103_sram_agent_work.source.words;
    }
    for (uint32_t index = 0; index < count; ++index) {
        destination_words[index] = source_words[index];
    }
    ++fake.dma_transfer_count;
    *count_address = 0u;
    *register_value(DMA1_ISR) |= 1u << 1;
}

uint32_t f103_sram_agent_test_mmio_read(uint32_t address) {
    if (address == DWT_CYCCNT) {
        fake.cycles += 7u;
        return fake.cycles;
    }
    if (address == DWT_CTRL) return fake.dwt_ctrl;
    if (address == CORE_DEMCR) return fake.demcr;
    if (address == TIM2_CNT) {
        advance_timer();
        return fake.timer_counter;
    }
    return *register_value(address);
}

void f103_sram_agent_test_mmio_write(uint32_t address, uint32_t value) {
    if (address == DWT_CYCCNT) {
        fake.cycles = value;
        return;
    }
    if (address == DWT_CTRL) {
        fake.dwt_ctrl = value;
        return;
    }
    if (address == CORE_DEMCR) {
        fake.demcr = value;
        return;
    }
    if (address == DMA1_IFCR) {
        *register_value(DMA1_ISR) &= ~value;
        return;
    }
    if (address == DMA1_CHANNEL1 && (value & 1u) != 0u) {
        *register_value(address) = value;
        simulate_dma();
        return;
    }
    if (address == TIM2_CNT) {
        fake.timer_counter = value;
        fake.timer_last_cycle = fake.cycles;
        *register_value(address) = value;
        return;
    }
    if (address == TIM2_CR1) advance_timer();
    if (address == TIM2_EGR && (value & 1u) != 0u) fake.timer_counter = 0u;
    *register_value(address) = value;
}

static void reset_fake(void) {
    memset(&fake, 0, sizeof(fake));
    *register_value(RCC_CR) = 1u << 1;
    *register_value(RCC_CFGR) = 0u;
    *register_value(RCC_APB1ENR) = 0u;
    *register_value(RCC_AHBENR) = 0u;
    *register_value(DMA1_ISR) = 0u;
    *register_value(DWT_CTRL) = 0u;
    *register_value(CORE_DEMCR) = 0u;
    *register_value(TIM2_ARR) = 0xffffu;
}

static void initialize_mailbox(f103_sram_agent_mailbox_t *mailbox, uint32_t mode,
                                uint32_t request, uint32_t count) {
    memset(mailbox, 0, sizeof(*mailbox));
    mailbox->completion_magic = 0u;
    mailbox->abi_version = F103_SRAM_AGENT_ABI_VERSION;
    mailbox->mailbox_bytes = F103_SRAM_AGENT_MAILBOX_BYTES;
    mailbox->request_sequence = request;
    mailbox->mode = mode;
    mailbox->case_count = count;
}

static uint32_t test_checksum_word(uint32_t checksum, uint32_t value) {
    for (uint32_t shift = 0; shift < 32u; shift += 8u) {
        checksum ^= (value >> shift) & 0xffu;
        checksum *= 16777619u;
    }
    return checksum;
}

static uint32_t test_request_checksum(const f103_sram_agent_mailbox_t *mailbox) {
    uint32_t checksum = 2166136261u;
    checksum = test_checksum_word(checksum, mailbox->abi_version);
    checksum = test_checksum_word(checksum, mailbox->mailbox_bytes);
    checksum = test_checksum_word(checksum, mailbox->request_sequence);
    checksum = test_checksum_word(checksum, mailbox->mode);
    checksum = test_checksum_word(checksum, mailbox->seed);
    checksum = test_checksum_word(checksum, mailbox->seed_mode);
    checksum = test_checksum_word(checksum, mailbox->case_count);
    for (uint32_t index = 0; index < F103_SRAM_AGENT_MAX_CASES; ++index) {
        checksum = test_checksum_word(checksum, mailbox->cases[index].item_count);
        checksum = test_checksum_word(checksum, mailbox->cases[index].repetitions);
    }
    return checksum;
}

static uint32_t test_result_checksum(const f103_sram_agent_mailbox_t *mailbox) {
    uint32_t checksum = 2166136261u;
    checksum = test_checksum_word(checksum, mailbox->abi_version);
    checksum = test_checksum_word(checksum, mailbox->mailbox_bytes);
    checksum = test_checksum_word(checksum, mailbox->request_sequence);
    checksum = test_checksum_word(checksum, mailbox->state);
    checksum = test_checksum_word(checksum, mailbox->status);
    checksum = test_checksum_word(checksum, mailbox->mode);
    checksum = test_checksum_word(checksum, mailbox->seed);
    checksum = test_checksum_word(checksum, mailbox->seed_mode);
    checksum = test_checksum_word(checksum, mailbox->case_count);
    checksum = test_checksum_word(checksum, mailbox->hclk_hz);
    checksum = test_checksum_word(checksum, mailbox->prng_version);
    for (uint32_t index = 0; index < F103_SRAM_AGENT_MAX_CASES; ++index) {
        checksum = test_checksum_word(checksum, mailbox->cases[index].item_count);
        checksum = test_checksum_word(checksum, mailbox->cases[index].repetitions);
    }
    for (uint32_t index = 0; index < F103_SRAM_AGENT_MAX_CASES; ++index) {
        const f103_sram_agent_result_t *result = &mailbox->results[index];
        checksum = test_checksum_word(checksum, result->effective_seed);
        checksum = test_checksum_word(checksum, result->item_count);
        checksum = test_checksum_word(checksum, result->repetitions);
        checksum = test_checksum_word(checksum, result->status);
        checksum = test_checksum_word(checksum, result->flags);
        checksum = test_checksum_word(checksum, result->measurement_overhead_cycles);
        checksum = test_checksum_word(checksum, result->primary_cycles);
        checksum = test_checksum_word(checksum, result->secondary_cycles);
        checksum = test_checksum_word(checksum, result->checksum_expected);
        checksum = test_checksum_word(checksum, result->checksum_forward);
        checksum = test_checksum_word(checksum, result->checksum_reverse);
        checksum = test_checksum_word(checksum, result->timer_ticks);
    }
    return test_checksum_word(checksum, mailbox->reserved[1]);
}

static void set_resident_request_checksum(f103_sram_agent_mailbox_t *mailbox,
                                          uint32_t previous_sequence) {
    mailbox->reserved[0] = RESIDENT_MAGIC;
    mailbox->reserved[1] = test_request_checksum(mailbox);
    mailbox->reserved[2] = 0u;
    mailbox->reserved[3] = previous_sequence;
}

static void test_dma_rotating_seed_two_copy(void) {
    reset_fake();
    f103_sram_agent_mailbox_t mailbox;
    initialize_mailbox(&mailbox, F103_SRAM_AGENT_MODE_DMA_PAIR, 17u, 2u);
    mailbox.seed = 0x13579bdfu;
    mailbox.seed_mode = F103_SRAM_AGENT_SEED_ROTATING;
    mailbox.cases[0].item_count = 7u;
    mailbox.cases[0].repetitions = 2u;
    mailbox.cases[1].item_count = F103_SRAM_AGENT_MAX_WORDS;
    mailbox.cases[1].repetitions = 1u;

    assert(f103_sram_agent_execute(&mailbox) == F103_SRAM_AGENT_STATUS_OK);
    assert(mailbox.completion_magic == F103_SRAM_AGENT_COMPLETION_MAGIC);
    assert(mailbox.state == F103_SRAM_AGENT_STATE_COMPLETE);
    assert(mailbox.hclk_hz == 8000000u);
    assert(mailbox.prng_version == 1u);
    assert(mailbox.results[0].effective_seed == mailbox.seed);
    assert(mailbox.results[1].effective_seed == 0xe5ad72e9u);
    for (uint32_t index = 0; index < 2u; ++index) {
          const volatile f103_sram_agent_result_t *result = &mailbox.results[index];
        assert(result->status == F103_SRAM_AGENT_STATUS_OK);
        assert((result->flags & (F103_SRAM_AGENT_RESULT_FORWARD_COMPLETE |
                                 F103_SRAM_AGENT_RESULT_REVERSE_COMPLETE |
                                 F103_SRAM_AGENT_RESULT_DATA_VERIFIED |
                                 F103_SRAM_AGENT_RESULT_GUARDS_VERIFIED)) == 15u);
        assert(result->checksum_expected == result->checksum_forward);
        assert(result->checksum_forward == result->checksum_reverse);
        assert(result->primary_cycles != 0u && result->secondary_cycles != 0u);
        assert(result->measurement_overhead_cycles != 0u);
    }
    assert(fake.dma_transfer_count == 6u);
    assert(*register_value(RCC_AHBENR) == 0u);
    assert(fake.dwt_ctrl == 0u && fake.demcr == 0u);
}

static void test_dma_fixed_seed(void) {
    reset_fake();
    f103_sram_agent_mailbox_t mailbox;
    initialize_mailbox(&mailbox, F103_SRAM_AGENT_MODE_DMA_PAIR, 18u, 2u);
    mailbox.seed = 0xaabbccddu;
    mailbox.seed_mode = F103_SRAM_AGENT_SEED_FIXED;
    mailbox.cases[0].item_count = 3u;
    mailbox.cases[0].repetitions = 1u;
    mailbox.cases[1].item_count = 11u;
    mailbox.cases[1].repetitions = 1u;

    assert(f103_sram_agent_execute(&mailbox) == F103_SRAM_AGENT_STATUS_OK);
    assert(mailbox.completion_magic == F103_SRAM_AGENT_COMPLETION_MAGIC);
    assert(mailbox.prng_version == 1u);
    assert(mailbox.results[0].effective_seed == mailbox.seed);
    assert(mailbox.results[1].effective_seed == mailbox.seed);
}

static void test_invalid_and_unknown_clock_are_bounded(void) {
    reset_fake();
    f103_sram_agent_mailbox_t mailbox;
    initialize_mailbox(&mailbox, F103_SRAM_AGENT_MODE_DMA_PAIR, 19u, 1u);
    mailbox.seed = 9u;
    mailbox.cases[0].item_count = F103_SRAM_AGENT_MAX_WORDS + 1u;
    mailbox.cases[0].repetitions = 1u;
    assert(f103_sram_agent_execute(&mailbox) == F103_SRAM_AGENT_STATUS_INVALID_CONFIG);
    assert(*register_value(RCC_AHBENR) == 0u);

    reset_fake();
    initialize_mailbox(&mailbox, F103_SRAM_AGENT_MODE_DMA_PAIR, 20u, 1u);
    mailbox.seed = 9u;
    mailbox.cases[0].item_count = 1u;
    mailbox.cases[0].repetitions = 1u;
    *register_value(RCC_CFGR) = 2u << 2;
    assert(f103_sram_agent_execute(&mailbox) == F103_SRAM_AGENT_STATUS_CLOCK_UNKNOWN);
    assert(mailbox.hclk_hz == 0u && *register_value(RCC_AHBENR) == 0u);
    assert(mailbox.results[0].status == F103_SRAM_AGENT_STATUS_CLOCK_UNKNOWN);
}

static void test_tim2_internal_start_stop(void) {
    reset_fake();
    f103_sram_agent_mailbox_t mailbox;
    initialize_mailbox(&mailbox, F103_SRAM_AGENT_MODE_TIM2_START_STOP, 21u, 2u);
    mailbox.cases[0].item_count = 64u;
    mailbox.cases[0].repetitions = 3u;
    mailbox.cases[1].item_count = 1024u;
    mailbox.cases[1].repetitions = 2u;

    assert(f103_sram_agent_execute(&mailbox) == F103_SRAM_AGENT_STATUS_OK);
    assert(mailbox.completion_magic == F103_SRAM_AGENT_COMPLETION_MAGIC && mailbox.hclk_hz == 8000000u);
    assert(mailbox.prng_version == 0u);
    for (uint32_t index = 0; index < 2u; ++index) {
        const volatile f103_sram_agent_result_t *result = &mailbox.results[index];
        uint32_t expected = F103_SRAM_AGENT_RESULT_TIMER_STARTED |
            F103_SRAM_AGENT_RESULT_TIMER_STOPPED | F103_SRAM_AGENT_RESULT_TIMER_ADVANCED |
            F103_SRAM_AGENT_RESULT_TIMER_STABLE;
        assert(result->status == F103_SRAM_AGENT_STATUS_OK);
        assert((result->flags & expected) == expected);
        assert(result->timer_ticks >= result->item_count * result->repetitions);
        assert(result->primary_cycles != 0u && result->secondary_cycles != 0u);
    }
    assert(*register_value(RCC_APB1ENR) == 0u);
}

static void test_resident_a_b_a_sequences_and_checksums(void) {
    const uint32_t modes[] = { F103_SRAM_AGENT_MODE_DMA_PAIR,
        F103_SRAM_AGENT_MODE_TIM2_START_STOP, F103_SRAM_AGENT_MODE_DMA_PAIR };
    f103_sram_agent_mailbox_t mailbox;
    uint32_t previous_sequence = 0u;
    for (uint32_t index = 0; index < 3u; ++index) {
        reset_fake();
        initialize_mailbox(&mailbox, modes[index], index + 1u, 1u);
        if (modes[index] == F103_SRAM_AGENT_MODE_DMA_PAIR) {
            mailbox.seed = 0x6d2b79f5u;
            mailbox.cases[0].item_count = 31u;
            mailbox.cases[0].repetitions = 2u;
        } else {
            mailbox.cases[0].item_count = 64u;
            mailbox.cases[0].repetitions = 2u;
        }
        set_resident_request_checksum(&mailbox, previous_sequence);

        assert(f103_sram_agent_execute(&mailbox) == F103_SRAM_AGENT_STATUS_OK);
        assert(mailbox.request_sequence == index + 1u);
        assert(mailbox.state == F103_SRAM_AGENT_STATE_COMPLETE);
        assert(mailbox.status == F103_SRAM_AGENT_STATUS_OK);
        assert(mailbox.reserved[0] == RESIDENT_MAGIC);
        assert(mailbox.reserved[3] == index + 1u);
        assert(mailbox.reserved[2] == test_result_checksum(&mailbox));
        assert(mailbox.results[0].status == F103_SRAM_AGENT_STATUS_OK);
        previous_sequence = index + 1u;
    }
}

static void test_resident_rejects_bad_request_checksum(void) {
    reset_fake();
    f103_sram_agent_mailbox_t mailbox;
    initialize_mailbox(&mailbox, F103_SRAM_AGENT_MODE_DMA_PAIR, 1u, 1u);
    mailbox.seed = 9u;
    mailbox.cases[0].item_count = 1u;
    mailbox.cases[0].repetitions = 1u;
    set_resident_request_checksum(&mailbox, 0u);
    mailbox.reserved[1] ^= 1u;

    assert(f103_sram_agent_execute(&mailbox) == F103_SRAM_AGENT_STATUS_INVALID_CONFIG);
    assert(mailbox.state == F103_SRAM_AGENT_STATE_FAILED);
    assert(mailbox.reserved[3] == 1u);
    assert(mailbox.reserved[2] == test_result_checksum(&mailbox));
}

int main(void) {
    test_dma_rotating_seed_two_copy();
    test_dma_fixed_seed();
    test_invalid_and_unknown_clock_are_bounded();
    test_tim2_internal_start_stop();
    test_resident_a_b_a_sequences_and_checksums();
    test_resident_rejects_bad_request_checksum();
    puts("STM32F103 SRAM agent offline fake-MMIO tests: PASS (not silicon evidence)");
    return 0;
}