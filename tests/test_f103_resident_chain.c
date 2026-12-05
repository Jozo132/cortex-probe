#define F103_RESIDENT_CHAIN_TEST 1
#include "../targets/stm32f103c8/sram-agent/agent.h"

#include <assert.h>
#include <stdio.h>
#include <string.h>

enum {
    TEST_REGISTER_COUNT = 96u
};

#define RCC_BASE UINT32_C(0x40021000)
#define RCC_CR RCC_BASE
#define RCC_CFGR (RCC_BASE + 4u)
#define RCC_CSR (RCC_BASE + 0x24u)
#define RCC_APB2ENR (RCC_BASE + 0x18u)
#define RCC_APB1ENR (RCC_BASE + 0x1cu)
#define RCC_AHBENR (RCC_BASE + 0x14u)
#define ADC1_BASE UINT32_C(0x40012400)
#define ADC1_SR ADC1_BASE
#define ADC1_CR1 (ADC1_BASE + 4u)
#define ADC1_CR2 (ADC1_BASE + 8u)
#define ADC1_SMPR1 (ADC1_BASE + 0x0cu)
#define ADC1_SQR1 (ADC1_BASE + 0x2cu)
#define ADC1_SQR2 (ADC1_BASE + 0x30u)
#define ADC1_SQR3 (ADC1_BASE + 0x34u)
#define ADC1_DR (ADC1_BASE + 0x4cu)
#define DMA1_BASE UINT32_C(0x40020000)
#define DMA1_ISR DMA1_BASE
#define DMA1_IFCR (DMA1_BASE + 4u)
#define DMA1_CHANNEL1 (DMA1_BASE + 8u)
#define TIM3_BASE UINT32_C(0x40000400)
#define TIM3_CR1 TIM3_BASE
#define TIM3_CR2 (TIM3_BASE + 4u)
#define TIM3_SMCR (TIM3_BASE + 8u)
#define TIM3_DIER (TIM3_BASE + 0x0cu)
#define TIM3_SR (TIM3_BASE + 0x10u)
#define TIM3_CNT (TIM3_BASE + 0x24u)
#define TIM3_PSC (TIM3_BASE + 0x28u)
#define TIM3_ARR (TIM3_BASE + 0x2cu)
#define NVIC_ISER0 UINT32_C(0xe000e100)
#define NVIC_ICER0 UINT32_C(0xe000e180)
#define NVIC_ISPR0 UINT32_C(0xe000e200)
#define NVIC_ICPR0 UINT32_C(0xe000e280)
#define NVIC_IABR0 UINT32_C(0xe000e300)
#define NVIC_IPR_WORD2 UINT32_C(0xe000e408)
#define SYST_CSR UINT32_C(0xe000e010)
#define SCB_ICSR UINT32_C(0xe000ed04)
#define CORE_DEMCR UINT32_C(0xe000edfc)
#define DWT_CTRL UINT32_C(0xe0001000)
#define DWT_CYCCNT UINT32_C(0xe0001004)

enum {
    DMA_CCR_EN = 1u,
    DMA_CCR_TCIE = 1u << 1,
    DMA_CCR_TEIE = 1u << 3,
    DMA_CCR_MINC = 1u << 7,
    DMA_CCR_PSIZE_16 = 1u << 8,
    DMA_CCR_MSIZE_16 = 1u << 10,
    DMA_CCR_PL_HIGH = 2u << 12,
    CHAIN_DMA_CCR_MASK = DMA_CCR_EN | DMA_CCR_TCIE | DMA_CCR_TEIE |
        DMA_CCR_MINC | DMA_CCR_PSIZE_16 | DMA_CCR_MSIZE_16 | DMA_CCR_PL_HIGH,
    CHAIN_ADC_CR2_MASK = (1u << 23) | (1u << 8) | (4u << 17) | (1u << 20) | 1u
};

typedef struct {
    uint32_t address[TEST_REGISTER_COUNT];
    uint32_t value[TEST_REGISTER_COUNT];
    uint32_t demcr;
    uint32_t dwt_ctrl;
    uint32_t cycles;
    uint32_t primask;
    uint32_t gpio_afio_writes;
    uint32_t reset_csr_writes;
    uint32_t poll_count;
    uint32_t suppress_irq;
    uint32_t inject_error;
    uint32_t expected_sample_time_code;
    uint32_t expected_conversion_count;
    uint32_t vector_valid;
    uint16_t *dma_target;
} fake_mmio_t;

static fake_mmio_t fake;

static uint32_t *reg(uint32_t address) {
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

uint32_t f103_resident_chain_test_mmio_read(uint32_t address) {
    if (address == CORE_DEMCR) return fake.demcr;
    if (address == DWT_CTRL) return fake.dwt_ctrl;
    if (address == DWT_CYCCNT) {
        fake.cycles += 4u;
        return fake.cycles;
    }
    return *reg(address);
}

void f103_resident_chain_test_mmio_write(uint32_t address, uint32_t value) {
    if (address == CORE_DEMCR) {
        fake.demcr = value;
        return;
    }
    if (address == DWT_CTRL) {
        fake.dwt_ctrl = value;
        return;
    }
    if (address == DWT_CYCCNT) {
        fake.cycles = value;
        return;
    }
    if (address == RCC_CSR) ++fake.reset_csr_writes;
    if ((address >= 0x40010800u && address < 0x40012000u) ||
        (address >= 0x40010000u && address < 0x40010400u)) {
        ++fake.gpio_afio_writes;
    }
    if (address == DMA1_IFCR) {
        *reg(DMA1_ISR) &= ~value;
        return;
    }
    if (address == NVIC_ICPR0) {
        *reg(NVIC_ISPR0) &= ~value;
        return;
    }
    if (address == NVIC_ICER0) {
        *reg(NVIC_ISER0) &= ~value;
        return;
    }
    if (address == ADC1_CR2) {
        *reg(address) = value & ~((1u << 2) | (1u << 3));
        return;
    }
    *reg(address) = value;
}

void f103_resident_chain_test_poll(void) {
    ++fake.poll_count;
    if (fake.poll_count != 4u) return;
    if ((*reg(TIM3_CR1) & 1u) == 0u) return;
    assert((*reg(TIM3_CR2) & 0x70u) == 0x20u);
    assert((*reg(ADC1_CR2) & CHAIN_ADC_CR2_MASK) == CHAIN_ADC_CR2_MASK);
    assert((*reg(ADC1_SMPR1) & (7u << 21)) ==
           (fake.expected_sample_time_code << 21));
    assert((*reg(ADC1_SQR1) & 15u) == 0u);
    assert((*reg(ADC1_SQR3) & 31u) == 17u);
    assert((*reg(DMA1_CHANNEL1) & CHAIN_DMA_CCR_MASK) == CHAIN_DMA_CCR_MASK);
    assert(*reg(DMA1_CHANNEL1 + 4u) == fake.expected_conversion_count);
    assert(*reg(DMA1_CHANNEL1 + 8u) == ADC1_DR);
    assert(*reg(DMA1_CHANNEL1 + 12u) == 0x20002000u);
    assert((*reg(NVIC_ISER0) & (1u << 11)) != 0u);
    if (fake.dma_target != 0) {
        for (uint32_t index = 0; index < fake.expected_conversion_count; ++index) {
            fake.dma_target[index] = (uint16_t)(0x510u + index);
        }
    }
    *reg(DMA1_CHANNEL1 + 4u) = 0u;
    *reg(DMA1_ISR) = fake.inject_error != 0u ? (1u << 3) : (1u << 1);
    if (fake.suppress_irq == 0u) DMA1_Channel1_IRQHandler();
}

uint32_t f103_resident_chain_test_irq_save_and_disable(void) {
    uint32_t previous = fake.primask;
    fake.primask = 1u;
    return previous;
}

void f103_resident_chain_test_irq_enable(void) {
    fake.primask = 0u;
}

void f103_resident_chain_test_irq_restore(uint32_t state) {
    fake.primask = state;
}

uint32_t f103_resident_chain_test_ipsr(void) {
    return 0u;
}

uint32_t f103_resident_chain_test_vector_ready(void) {
    return fake.vector_valid;
}

void f103_resident_chain_test_instruction_pair(uint32_t *nop_result,
                                               uint32_t *alu_result) {
    *nop_result = 0u;
    *alu_result = 16u;
    fake.cycles += 16u;
}

static void reset_fake(void) {
    memset(&fake, 0, sizeof(fake));
    *reg(RCC_CR) = 1u << 1;
    *reg(RCC_CFGR) = 0u;
    *reg(RCC_CSR) = (1u << 26) | (1u << 28);
    fake.vector_valid = 1u;
    *reg(DMA1_CHANNEL1) = 1u << 7;
    *reg(DMA1_CHANNEL1 + 4u) = 9u;
    *reg(DMA1_CHANNEL1 + 8u) = 0x12345678u;
    *reg(DMA1_CHANNEL1 + 12u) = 0x23456789u;
    *reg(TIM3_CR1) = 0u;
    *reg(TIM3_CR2) = 0x10u;
    *reg(TIM3_SMCR) = 3u;
    *reg(TIM3_DIER) = 0u;
    *reg(TIM3_CNT) = 7u;
    *reg(TIM3_PSC) = 2u;
    *reg(TIM3_ARR) = 0x4321u;
    *reg(ADC1_CR1) = 0x20u;
    *reg(ADC1_CR2) = 0u;
    *reg(ADC1_SMPR1) = 0x12345678u;
    *reg(ADC1_SQR1) = 0x10u;
    *reg(ADC1_SQR2) = 0x20u;
    *reg(ADC1_SQR3) = 0x30u;
    *reg(NVIC_IPR_WORD2) = 0x60000000u;
}

static void assert_claimed_state_restored(void) {
    assert(*reg(RCC_AHBENR) == 0u);
    assert(*reg(RCC_APB1ENR) == 0u);
    assert(*reg(RCC_APB2ENR) == 0u);
    assert(*reg(RCC_CFGR) == 0u);
    assert(*reg(DMA1_CHANNEL1) == (1u << 7));
    assert(*reg(DMA1_CHANNEL1 + 4u) == 9u);
    assert(*reg(DMA1_CHANNEL1 + 8u) == 0x12345678u);
    assert(*reg(DMA1_CHANNEL1 + 12u) == 0x23456789u);
    assert(*reg(TIM3_CR1) == 0u);
    assert(*reg(TIM3_CR2) == 0x10u);
    assert(*reg(TIM3_SMCR) == 3u);
    assert(*reg(TIM3_DIER) == 0u);
    assert(*reg(TIM3_CNT) == 7u);
    assert(*reg(TIM3_PSC) == 2u);
    assert(*reg(TIM3_ARR) == 0x4321u);
    assert(*reg(ADC1_CR1) == 0x20u);
    assert(*reg(ADC1_CR2) == 0u);
    assert(*reg(ADC1_SMPR1) == 0x12345678u);
    assert(*reg(ADC1_SQR1) == 0x10u);
    assert(*reg(ADC1_SQR2) == 0x20u);
    assert(*reg(ADC1_SQR3) == 0x30u);
    assert(*reg(NVIC_IPR_WORD2) == 0x60000000u);
    assert(*reg(NVIC_ISER0) == 0u);
    assert(*reg(NVIC_ISPR0) == 0u);
    assert(fake.gpio_afio_writes == 0u);
    assert(fake.primask == 0u);
}

static f103_sram_agent_chain_case_t valid_case(void) {
    f103_sram_agent_chain_case_t request = {
        .timer_prescaler = 0u,
        .timer_period_ticks = 2048u,
        .conversion_count = 4u,
        .sample_time_code = 7u,
        .enable_dwt = 1u
    };
    return request;
}

static void test_success_and_reset_between_cases(void) {
    reset_fake();
    f103_sram_agent_chain_case_t request = valid_case();
    f103_sram_agent_chain_result_t result;
    fake.expected_sample_time_code = request.sample_time_code;
    fake.expected_conversion_count = request.conversion_count;
    fake.dma_target = result.samples;
    assert(f103_sram_agent_run_internal_chain(&request, &result) == F103_SRAM_AGENT_STATUS_OK);
    assert(result.status == F103_SRAM_AGENT_STATUS_OK);
    assert(result.irq_count == 1u && result.transferred_count == request.conversion_count);
    assert((result.flags & (F103_SRAM_AGENT_CHAIN_RESULT_DMA_COMPLETE |
                            F103_SRAM_AGENT_CHAIN_RESULT_IRQ_OBSERVED |
                            F103_SRAM_AGENT_CHAIN_RESULT_SEQUENCE_COUNT_VERIFIED |
                            F103_SRAM_AGENT_CHAIN_RESULT_DWT_ENABLED |
                            F103_SRAM_AGENT_CHAIN_RESULT_RAW_ADC_CODES)) == 31u);
    assert(result.timer_start_to_first_irq_cycles != 0u);
    assert(result.timer_start_to_completion_cycles >= result.timer_start_to_first_irq_cycles);
    assert(result.dwt_read_overhead_cycles != 0u);
    for (uint32_t index = 0; index < request.conversion_count; ++index) {
        assert(result.samples[index] == (uint16_t)(0x510u + index));
    }
    assert_claimed_state_restored();

    static const f103_sram_agent_chain_case_t pairwise_cases[] = {
        {0u, 2048u, 1u, 5u, 0u},
        {0u, 8192u, 4u, 6u, 0u},
        {7u, 256u, 8u, 7u, 0u},
        {7u, 1024u, 1u, 6u, 0u},
        {3u, 512u, 2u, 5u, 0u},
        {1u, 1024u, 4u, 7u, 0u},
        {3u, 512u, 8u, 6u, 0u},
        {7u, 8192u, 2u, 5u, 0u}
    };
    for (uint32_t index = 0; index < sizeof(pairwise_cases) / sizeof(pairwise_cases[0]); ++index) {
        reset_fake();
        request = pairwise_cases[index];
        request.enable_dwt = index & 1u;
        fake.expected_sample_time_code = request.sample_time_code;
        fake.expected_conversion_count = request.conversion_count;
        fake.dma_target = result.samples;
        uint32_t saved_cycles = fake.cycles;
        assert(f103_sram_agent_run_internal_chain(&request, &result) ==
               F103_SRAM_AGENT_STATUS_OK);
        assert(result.status == F103_SRAM_AGENT_STATUS_OK);
        assert(result.irq_count == 1u &&
               result.transferred_count == request.conversion_count);
        assert((result.flags & F103_SRAM_AGENT_CHAIN_RESULT_RAW_ADC_CODES) != 0u);
        assert(((result.flags & F103_SRAM_AGENT_CHAIN_RESULT_DWT_ENABLED) != 0u) ==
               (request.enable_dwt != 0u));
        assert((request.enable_dwt != 0u) || fake.cycles == saved_cycles);
        assert_claimed_state_restored();
    }
}

static void test_bounded_failures_and_invalid_cases(void) {
    reset_fake();
    f103_sram_agent_chain_case_t request = valid_case();
    f103_sram_agent_chain_result_t result;
    request.timer_period_ticks = 16u;
    assert(f103_sram_agent_run_internal_chain(&request, &result) ==
           F103_SRAM_AGENT_STATUS_INVALID_CONFIG);
    assert(*reg(RCC_AHBENR) == 0u && fake.gpio_afio_writes == 0u);

        request = valid_case();
        fake.vector_valid = 0u;
        assert(f103_sram_agent_run_internal_chain(&request, &result) ==
            F103_SRAM_AGENT_STATUS_VECTOR_INVALID);
        assert(*reg(RCC_AHBENR) == 0u && fake.gpio_afio_writes == 0u);

        reset_fake();
        request = valid_case();
        *reg(SYST_CSR) = 1u << 1;
        assert(f103_sram_agent_run_internal_chain(&request, &result) ==
            F103_SRAM_AGENT_STATUS_RESOURCE_BUSY);
        assert(*reg(RCC_AHBENR) == 0u && fake.gpio_afio_writes == 0u);

        reset_fake();
    request = valid_case();
    fake.suppress_irq = 1u;
    fake.expected_sample_time_code = request.sample_time_code;
    fake.expected_conversion_count = request.conversion_count;
    fake.dma_target = result.samples;
    assert(f103_sram_agent_run_internal_chain(&request, &result) ==
           F103_SRAM_AGENT_STATUS_IRQ_TIMEOUT);
    assert(fake.poll_count != 0u);
    assert_claimed_state_restored();

    reset_fake();
    request = valid_case();
    fake.inject_error = 1u;
    fake.expected_sample_time_code = request.sample_time_code;
    fake.expected_conversion_count = request.conversion_count;
    fake.dma_target = result.samples;
    assert(f103_sram_agent_run_internal_chain(&request, &result) ==
           F103_SRAM_AGENT_STATUS_DMA_ERROR);
    assert_claimed_state_restored();

    reset_fake();
    request = valid_case();
    *reg(RCC_APB1ENR) = 1u << 1;
    assert(f103_sram_agent_run_internal_chain(&request, &result) ==
           F103_SRAM_AGENT_STATUS_RESOURCE_BUSY);
    assert(*reg(RCC_APB1ENR) == (1u << 1));
}

static void test_read_only_reset_flags_and_matched_dwt_pair(void) {
    assert(F103_SRAM_AGENT_DMA1_CHANNEL1_IRQ == 11u);
    assert(F103_SRAM_AGENT_DMA1_CHANNEL1_VECTOR_INDEX == 16u +
           F103_SRAM_AGENT_DMA1_CHANNEL1_IRQ);
    reset_fake();
    uint32_t flags = f103_sram_agent_read_reset_flags();
    assert((flags & F103_SRAM_AGENT_RESET_PIN) != 0u);
    assert((flags & F103_SRAM_AGENT_RESET_SOFTWARE) != 0u);
    assert(fake.reset_csr_writes == 0u);

    f103_sram_agent_dwt_pair_result_t result;
    assert(f103_sram_agent_run_dwt_instruction_pair(&result) == F103_SRAM_AGENT_STATUS_OK);
    assert(result.nop_result == 0u && result.alu_result == 16u);
    assert(result.nop_cycles != 0u && result.alu_cycles != 0u);
    assert(result.dwt_read_overhead_cycles != 0u);
    assert(fake.demcr == 0u && fake.dwt_ctrl == 0u);
    assert(fake.primask == 0u);
}

int main(void) {
    test_success_and_reset_between_cases();
    test_bounded_failures_and_invalid_cases();
    test_read_only_reset_flags_and_matched_dwt_pair();
    puts("STM32F103 resident internal-chain fake-MMIO tests: PASS (not silicon evidence)");
    return 0;
}