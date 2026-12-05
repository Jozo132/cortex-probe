#include "agent.h"

#ifndef F103_RESIDENT_CHAIN_TEST
#define MMIO_READ(address) (*(volatile uint32_t *)(uintptr_t)(address))
#define MMIO_WRITE(address, value) (*(volatile uint32_t *)(uintptr_t)(address) = (value))
#else
extern uint32_t f103_resident_chain_test_mmio_read(uint32_t address);
extern void f103_resident_chain_test_mmio_write(uint32_t address, uint32_t value);
extern void f103_resident_chain_test_poll(void);
extern uint32_t f103_resident_chain_test_irq_save_and_disable(void);
extern void f103_resident_chain_test_irq_enable(void);
extern void f103_resident_chain_test_irq_restore(uint32_t state);
extern uint32_t f103_resident_chain_test_ipsr(void);
extern uint32_t f103_resident_chain_test_vector_ready(void);
extern void f103_resident_chain_test_instruction_pair(uint32_t *nop_result,
                                                       uint32_t *alu_result);
#define MMIO_READ(address) f103_resident_chain_test_mmio_read(address)
#define MMIO_WRITE(address, value) f103_resident_chain_test_mmio_write((address), (value))
#endif

enum {
    DMA1_CHANNEL1_IRQ = F103_SRAM_AGENT_DMA1_CHANNEL1_IRQ,
    RCC_DMA1EN = 1u,
    RCC_TIM3EN = 1u << 1,
    RCC_ADC1EN = 1u << 9,
    RCC_CR_HSIRDY = 1u << 1,
    RCC_CFGR_SWS_MASK = 3u << 2,
    RCC_CFGR_HPRE_MASK = 15u << 4,
    RCC_CFGR_PPRE1_MASK = 7u << 8,
    RCC_CFGR_PPRE2_MASK = 7u << 11,
    RCC_CFGR_ADCPRE_MASK = 3u << 14,
    ADC_CR2_ADON = 1u,
    ADC_CR2_CAL = 1u << 2,
    ADC_CR2_RSTCAL = 1u << 3,
    ADC_CR2_DMA = 1u << 8,
    ADC_CR2_EXTSEL_TIM3_TRGO = 4u << 17,
    ADC_CR2_EXTTRIG = 1u << 20,
    ADC_CR2_TSVREFE = 1u << 23,
    ADC_SMPR1_CHANNEL17_MASK = 7u << 21,
    ADC_SQR3_CHANNEL17 = 17u,
    TIM_CR1_CEN = 1u,
    TIM_CR2_MMS_UPDATE = 2u << 4,
    DMA_CCR_EN = 1u,
    DMA_CCR_TCIE = 1u << 1,
    DMA_CCR_TEIE = 1u << 3,
    DMA_CCR_MINC = 1u << 7,
    DMA_CCR_PSIZE_16 = 1u << 8,
    DMA_CCR_MSIZE_16 = 1u << 10,
    DMA_CCR_PL_HIGH = 2u << 12,
    DMA_ISR_TCIF1 = 1u << 1,
    DMA_ISR_TEIF1 = 1u << 3,
    DMA_ISR_CHANNEL1_MASK = 15u,
    DEMCR_TRCENA = 1u << 24,
    DWT_CTRL_NOCYCCNT = 1u << 25,
    DWT_CTRL_CYCCNTENA = 1u,
    CHAIN_TIMEOUT_BASE_POLLS = 20000u,
    CHAIN_MAX_TIMER_PERIOD_TICKS = 8192u,
    CHAIN_MAX_TIMER_HCLK_WINDOW = 524288u,
    CHAIN_MIN_TRIGGER_HCLK_CYCLES = 2048u,
    CHAIN_SETTLE_ITERATIONS = 160u,
    DWT_OVERHEAD_SAMPLES = 16u,
    DWT_PAIR_INSTRUCTIONS = 16u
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
#define TIM3_EGR (TIM3_BASE + 0x14u)
#define TIM3_CNT (TIM3_BASE + 0x24u)
#define TIM3_PSC (TIM3_BASE + 0x28u)
#define TIM3_ARR (TIM3_BASE + 0x2cu)
#define NVIC_ISER0 UINT32_C(0xe000e100)
#define NVIC_ISER1 UINT32_C(0xe000e104)
#define NVIC_ICER0 UINT32_C(0xe000e180)
#define NVIC_ISPR0 UINT32_C(0xe000e200)
#define NVIC_ISPR1 UINT32_C(0xe000e204)
#define NVIC_ICPR0 UINT32_C(0xe000e280)
#define NVIC_IABR0 UINT32_C(0xe000e300)
#define NVIC_IABR1 UINT32_C(0xe000e304)
#define NVIC_IPR_WORD2 UINT32_C(0xe000e408)
#define SYST_CSR UINT32_C(0xe000e010)
#define SCB_ICSR UINT32_C(0xe000ed04)
#define SCB_VTOR UINT32_C(0xe000ed08)

#define CORE_DEMCR 0xe000edfcu
#define DWT_CTRL 0xe0001000u
#define DWT_CYCCNT 0xe0001004u
typedef struct {
    uint32_t demcr;
    uint32_t ctrl;
    uint32_t cyccnt;
} dwt_saved_state_t;

typedef struct {
    uint32_t cfgr;
    uint32_t ahbenr;
    uint32_t apb1enr;
    uint32_t apb2enr;
    uint32_t tim3_cr1;
    uint32_t tim3_cr2;
    uint32_t tim3_smcr;
    uint32_t tim3_dier;
    uint32_t tim3_cnt;
    uint32_t tim3_psc;
    uint32_t tim3_arr;
    uint32_t adc_cr1;
    uint32_t adc_cr2;
    uint32_t adc_smpr1;
    uint32_t adc_sqr1;
    uint32_t adc_sqr2;
    uint32_t adc_sqr3;
    uint32_t dma_ccr;
    uint32_t dma_cndtr;
    uint32_t dma_cpar;
    uint32_t dma_cmar;
    uint32_t nvic_priority;
} chain_saved_state_t;

static volatile f103_sram_agent_chain_result_t *active_result;
static volatile uint32_t active_done;
static volatile uint32_t active_timer_start;
static volatile uint32_t active_dwt;

static uint32_t cycle_count(void) {
    return MMIO_READ(DWT_CYCCNT);
}

static void data_barrier(void) {
#ifndef F103_RESIDENT_CHAIN_TEST
    __asm volatile("dmb" ::: "memory");
#else
    __asm volatile("" ::: "memory");
#endif
}

static void interrupt_barrier(void) {
#ifndef F103_RESIDENT_CHAIN_TEST
    __asm volatile("dsb\nisb" ::: "memory");
#else
    __asm volatile("" ::: "memory");
#endif
}

static uint32_t irq_save_and_disable(void) {
#ifdef F103_RESIDENT_CHAIN_TEST
    return f103_resident_chain_test_irq_save_and_disable();
#else
    uint32_t state;
    __asm volatile("mrs %0, primask\ncpsid i" : "=r"(state) :: "memory");
    return state;
#endif
}

static void irq_enable(void) {
#ifdef F103_RESIDENT_CHAIN_TEST
    f103_resident_chain_test_irq_enable();
#else
    __asm volatile("cpsie i" ::: "memory");
#endif
}

static void irq_restore(uint32_t state) {
#ifdef F103_RESIDENT_CHAIN_TEST
    f103_resident_chain_test_irq_restore(state);
#else
    __asm volatile("msr primask, %0" :: "r"(state) : "memory");
#endif
}

static uint32_t exception_number(void) {
#ifdef F103_RESIDENT_CHAIN_TEST
    return f103_resident_chain_test_ipsr();
#else
    uint32_t value;
    __asm volatile("mrs %0, ipsr" : "=r"(value));
    return value;
#endif
}

static int system_interrupts_quiet(void) {
    uint32_t pending = MMIO_READ(SCB_ICSR);
    return (MMIO_READ(SYST_CSR) & (1u << 1)) == 0u &&
           (pending & ((1u << 26) | (1u << 28))) == 0u;
}

static int active_vector_ready(void) {
#ifdef F103_RESIDENT_CHAIN_TEST
    return f103_resident_chain_test_vector_ready() != 0u;
#else
    uint32_t vector_base = MMIO_READ(SCB_VTOR);
    if ((vector_base & 0x7fu) != 0u) return 0;
    uint32_t vector_address = vector_base +
        F103_SRAM_AGENT_DMA1_CHANNEL1_VECTOR_INDEX * (uint32_t)sizeof(uint32_t);
    uint32_t expected = (uint32_t)(uintptr_t)&DMA1_Channel1_IRQHandler;
    return MMIO_READ(vector_address) == expected;
#endif
}

static int known_clock_tree(void) {
    uint32_t config = MMIO_READ(RCC_CFGR);
    return (MMIO_READ(RCC_CR) & RCC_CR_HSIRDY) != 0u &&
           (config & (RCC_CFGR_SWS_MASK | RCC_CFGR_HPRE_MASK |
                      RCC_CFGR_PPRE1_MASK | RCC_CFGR_PPRE2_MASK)) == 0u;
}

static int dwt_start(dwt_saved_state_t *saved) {
    saved->demcr = MMIO_READ(CORE_DEMCR);
    saved->ctrl = MMIO_READ(DWT_CTRL);
    saved->cyccnt = MMIO_READ(DWT_CYCCNT);
    MMIO_WRITE(CORE_DEMCR, saved->demcr | DEMCR_TRCENA);
    if ((saved->ctrl & DWT_CTRL_NOCYCCNT) != 0u) {
        MMIO_WRITE(CORE_DEMCR, saved->demcr);
        return 0;
    }
    MMIO_WRITE(DWT_CYCCNT, 0u);
    MMIO_WRITE(DWT_CTRL, saved->ctrl | DWT_CTRL_CYCCNTENA);
    if ((MMIO_READ(DWT_CTRL) & DWT_CTRL_CYCCNTENA) == 0u) {
        MMIO_WRITE(DWT_CTRL, saved->ctrl);
        MMIO_WRITE(DWT_CYCCNT, saved->cyccnt);
        MMIO_WRITE(CORE_DEMCR, saved->demcr);
        return 0;
    }
    return 1;
}

static void dwt_restore(const dwt_saved_state_t *saved) {
    MMIO_WRITE(DWT_CTRL, saved->ctrl);
    MMIO_WRITE(DWT_CYCCNT, saved->cyccnt);
    MMIO_WRITE(CORE_DEMCR, saved->demcr);
}

static uint32_t measure_dwt_read_overhead(void) {
    uint32_t minimum = 0xffffffffu;
    for (uint32_t sample = 0; sample < DWT_OVERHEAD_SAMPLES; ++sample) {
        data_barrier();
        uint32_t start = cycle_count();
        data_barrier();
        uint32_t finish = cycle_count();
        uint32_t elapsed = finish - start;
        if (elapsed < minimum) minimum = elapsed;
    }
    return minimum;
}

static void clear_chain_result(volatile f103_sram_agent_chain_result_t *result) {
    result->status = F103_SRAM_AGENT_STATUS_NOT_RUN;
    result->flags = 0u;
    result->timer_prescaler = 0u;
    result->timer_period_ticks = 0u;
    result->conversion_count = 0u;
    result->sample_time_code = 0u;
    result->transferred_count = 0u;
    result->irq_count = 0u;
    result->timer_start_to_first_irq_cycles = 0u;
    result->timer_start_to_completion_cycles = 0u;
    result->dwt_read_overhead_cycles = 0u;
    result->dma_flags = 0u;
    result->guard_before = 0xc36a9455u;
    result->guard_after = 0x5ca368aau;
    for (uint32_t index = 0; index < F103_SRAM_AGENT_CHAIN_MAX_CONVERSIONS; ++index) {
        result->samples[index] = 0xcafeu;
    }
}

static uint32_t sample_conversion_hclk_cycles(uint32_t sample_time_code) {
    if (sample_time_code == 5u) return 408u;
    if (sample_time_code == 6u) return 504u;
    if (sample_time_code == 7u) return 1512u;
    return 0u;
}

static uint32_t validate_chain_case(const f103_sram_agent_chain_case_t *request) {
    if (request == 0 || request->timer_prescaler > 7u ||
        request->timer_period_ticks < 8u ||
        request->timer_period_ticks > CHAIN_MAX_TIMER_PERIOD_TICKS ||
        request->conversion_count == 0u ||
        request->conversion_count > F103_SRAM_AGENT_CHAIN_MAX_CONVERSIONS ||
        request->enable_dwt > 1u) {
        return F103_SRAM_AGENT_STATUS_INVALID_CONFIG;
    }
    uint32_t conversion_cycles = sample_conversion_hclk_cycles(request->sample_time_code);
    if (conversion_cycles == 0u ||
        request->timer_period_ticks * (request->timer_prescaler + 1u) <
            CHAIN_MIN_TRIGGER_HCLK_CYCLES ||
        request->timer_period_ticks * (request->timer_prescaler + 1u) <
            conversion_cycles + 256u) {
        return F103_SRAM_AGENT_STATUS_INVALID_CONFIG;
    }
    if (request->timer_period_ticks * (request->timer_prescaler + 1u) *
            request->conversion_count > CHAIN_MAX_TIMER_HCLK_WINDOW) {
        return F103_SRAM_AGENT_STATUS_INVALID_CONFIG;
    }
    return F103_SRAM_AGENT_STATUS_OK;
}

static int nvic_quiet(void) {
    return MMIO_READ(NVIC_ISER0) == 0u && MMIO_READ(NVIC_ISER1) == 0u &&
           MMIO_READ(NVIC_ISPR0) == 0u && MMIO_READ(NVIC_ISPR1) == 0u &&
           MMIO_READ(NVIC_IABR0) == 0u && MMIO_READ(NVIC_IABR1) == 0u;
}

static void save_chain_state(chain_saved_state_t *saved) {
    saved->cfgr = MMIO_READ(RCC_CFGR);
    saved->ahbenr = MMIO_READ(RCC_AHBENR);
    saved->apb1enr = MMIO_READ(RCC_APB1ENR);
    saved->apb2enr = MMIO_READ(RCC_APB2ENR);
    saved->tim3_cr1 = MMIO_READ(TIM3_CR1);
    saved->tim3_cr2 = MMIO_READ(TIM3_CR2);
    saved->tim3_smcr = MMIO_READ(TIM3_SMCR);
    saved->tim3_dier = MMIO_READ(TIM3_DIER);
    saved->tim3_cnt = MMIO_READ(TIM3_CNT);
    saved->tim3_psc = MMIO_READ(TIM3_PSC);
    saved->tim3_arr = MMIO_READ(TIM3_ARR);
    saved->adc_cr1 = MMIO_READ(ADC1_CR1);
    saved->adc_cr2 = MMIO_READ(ADC1_CR2);
    saved->adc_smpr1 = MMIO_READ(ADC1_SMPR1);
    saved->adc_sqr1 = MMIO_READ(ADC1_SQR1);
    saved->adc_sqr2 = MMIO_READ(ADC1_SQR2);
    saved->adc_sqr3 = MMIO_READ(ADC1_SQR3);
    saved->dma_ccr = MMIO_READ(DMA1_CHANNEL1);
    saved->dma_cndtr = MMIO_READ(DMA1_CHANNEL1 + 4u);
    saved->dma_cpar = MMIO_READ(DMA1_CHANNEL1 + 8u);
    saved->dma_cmar = MMIO_READ(DMA1_CHANNEL1 + 12u);
    saved->nvic_priority = MMIO_READ(NVIC_IPR_WORD2);
}

static uint32_t check_claimable_state(void) {
    if ((MMIO_READ(TIM3_CR1) & TIM_CR1_CEN) != 0u ||
        MMIO_READ(TIM3_SR) != 0u || MMIO_READ(ADC1_SR) != 0u ||
        (MMIO_READ(ADC1_CR2) & ADC_CR2_ADON) != 0u ||
        (MMIO_READ(DMA1_CHANNEL1) & DMA_CCR_EN) != 0u ||
        (MMIO_READ(DMA1_ISR) & DMA_ISR_CHANNEL1_MASK) != 0u) {
        return F103_SRAM_AGENT_STATUS_RESOURCE_BUSY;
    }
    return F103_SRAM_AGENT_STATUS_OK;
}

static void restore_chain_state(const chain_saved_state_t *saved) {
    MMIO_WRITE(TIM3_CR1, 0u);
    MMIO_WRITE(DMA1_CHANNEL1, 0u);
    MMIO_WRITE(ADC1_CR2, 0u);
    MMIO_WRITE(NVIC_ICER0, 1u << DMA1_CHANNEL1_IRQ);
    MMIO_WRITE(NVIC_ICPR0, 1u << DMA1_CHANNEL1_IRQ);
    MMIO_WRITE(DMA1_IFCR, DMA_ISR_CHANNEL1_MASK);
    MMIO_WRITE(DMA1_CHANNEL1 + 4u, saved->dma_cndtr);
    MMIO_WRITE(DMA1_CHANNEL1 + 8u, saved->dma_cpar);
    MMIO_WRITE(DMA1_CHANNEL1 + 12u, saved->dma_cmar);
    MMIO_WRITE(DMA1_CHANNEL1, saved->dma_ccr);
    MMIO_WRITE(TIM3_CR1, 0u);
    MMIO_WRITE(TIM3_CR2, saved->tim3_cr2);
    MMIO_WRITE(TIM3_SMCR, saved->tim3_smcr);
    MMIO_WRITE(TIM3_DIER, saved->tim3_dier);
    MMIO_WRITE(TIM3_CNT, saved->tim3_cnt);
    MMIO_WRITE(TIM3_PSC, saved->tim3_psc);
    MMIO_WRITE(TIM3_ARR, saved->tim3_arr);
    MMIO_WRITE(TIM3_SR, 0u);
    MMIO_WRITE(TIM3_CR1, saved->tim3_cr1);
    MMIO_WRITE(ADC1_CR1, saved->adc_cr1);
    MMIO_WRITE(ADC1_SMPR1, saved->adc_smpr1);
    MMIO_WRITE(ADC1_SQR1, saved->adc_sqr1);
    MMIO_WRITE(ADC1_SQR2, saved->adc_sqr2);
    MMIO_WRITE(ADC1_SQR3, saved->adc_sqr3);
    MMIO_WRITE(ADC1_SR, 0u);
    MMIO_WRITE(ADC1_CR2, saved->adc_cr2);
    MMIO_WRITE(NVIC_IPR_WORD2, saved->nvic_priority);
    MMIO_WRITE(RCC_CFGR, saved->cfgr);
    MMIO_WRITE(RCC_AHBENR, saved->ahbenr);
    MMIO_WRITE(RCC_APB1ENR, saved->apb1enr);
    MMIO_WRITE(RCC_APB2ENR, saved->apb2enr);
}

static uint32_t poll_adc_calibration(uint32_t mask) {
    for (uint32_t poll = 0; poll < 100000u; ++poll) {
        if ((MMIO_READ(ADC1_CR2) & mask) == 0u) return F103_SRAM_AGENT_STATUS_OK;
    }
    return F103_SRAM_AGENT_STATUS_ADC_TIMEOUT;
}

static uint32_t prepare_adc(const f103_sram_agent_chain_case_t *request) {
    uint32_t sample = request->sample_time_code << 21;
    MMIO_WRITE(ADC1_CR1, 0u);
    MMIO_WRITE(ADC1_SMPR1,
               (MMIO_READ(ADC1_SMPR1) & ~ADC_SMPR1_CHANNEL17_MASK) | sample);
    MMIO_WRITE(ADC1_SQR1, 0u);
    MMIO_WRITE(ADC1_SQR2, 0u);
    MMIO_WRITE(ADC1_SQR3, ADC_SQR3_CHANNEL17);
    MMIO_WRITE(ADC1_CR2, ADC_CR2_ADON | ADC_CR2_TSVREFE);
    for (volatile uint32_t settle = 0; settle < CHAIN_SETTLE_ITERATIONS; ++settle) {
        __asm volatile("" ::: "memory");
    }
    MMIO_WRITE(ADC1_CR2, ADC_CR2_ADON | ADC_CR2_TSVREFE | ADC_CR2_RSTCAL);
    uint32_t status = poll_adc_calibration(ADC_CR2_RSTCAL);
    if (status != F103_SRAM_AGENT_STATUS_OK) return status;
    MMIO_WRITE(ADC1_CR2, ADC_CR2_ADON | ADC_CR2_TSVREFE | ADC_CR2_CAL);
    status = poll_adc_calibration(ADC_CR2_CAL);
    if (status != F103_SRAM_AGENT_STATUS_OK) return status;
    MMIO_WRITE(ADC1_CR2, ADC_CR2_ADON | ADC_CR2_TSVREFE | ADC_CR2_DMA |
               ADC_CR2_EXTSEL_TIM3_TRGO | ADC_CR2_EXTTRIG);
    return F103_SRAM_AGENT_STATUS_OK;
}

static void prepare_timer(const f103_sram_agent_chain_case_t *request) {
    MMIO_WRITE(TIM3_CR1, 0u);
    MMIO_WRITE(TIM3_CR2, TIM_CR2_MMS_UPDATE);
    MMIO_WRITE(TIM3_SMCR, 0u);
    MMIO_WRITE(TIM3_DIER, 0u);
    MMIO_WRITE(TIM3_PSC, request->timer_prescaler);
    MMIO_WRITE(TIM3_ARR, request->timer_period_ticks - 1u);
    MMIO_WRITE(TIM3_CNT, 0u);
    MMIO_WRITE(TIM3_EGR, 1u);
    MMIO_WRITE(TIM3_SR, 0u);
}

static uint32_t dma_buffer_address(volatile f103_sram_agent_chain_result_t *result) {
#ifdef F103_RESIDENT_CHAIN_TEST
    (void)result;
    return 0x20002000u;
#else
    return (uint32_t)(uintptr_t)&result->samples[0];
#endif
}

static void prepare_dma(volatile f103_sram_agent_chain_result_t *result,
                        uint32_t conversion_count) {
    MMIO_WRITE(DMA1_IFCR, DMA_ISR_CHANNEL1_MASK);
    MMIO_WRITE(DMA1_CHANNEL1, 0u);
    MMIO_WRITE(DMA1_CHANNEL1 + 4u, conversion_count);
    MMIO_WRITE(DMA1_CHANNEL1 + 8u, ADC1_DR);
    MMIO_WRITE(DMA1_CHANNEL1 + 12u, dma_buffer_address(result));
    uint32_t priority = MMIO_READ(NVIC_IPR_WORD2);
    MMIO_WRITE(NVIC_IPR_WORD2, (priority & 0x00ffffffu) | 0xf0000000u);
    MMIO_WRITE(NVIC_ICPR0, 1u << DMA1_CHANNEL1_IRQ);
    MMIO_WRITE(DMA1_CHANNEL1, DMA_CCR_TCIE | DMA_CCR_TEIE | DMA_CCR_MINC |
               DMA_CCR_PSIZE_16 | DMA_CCR_MSIZE_16 | DMA_CCR_PL_HIGH);
}

static uint32_t run_chain_case(const f103_sram_agent_chain_case_t *request,
                               volatile f103_sram_agent_chain_result_t *result,
                               dwt_saved_state_t *saved_dwt,
                               uint32_t *dwt_started) {
    uint32_t saved_ahbenr = MMIO_READ(RCC_AHBENR);
    uint32_t saved_apb1enr = MMIO_READ(RCC_APB1ENR);
    uint32_t saved_apb2enr = MMIO_READ(RCC_APB2ENR);
    if ((saved_ahbenr & RCC_DMA1EN) != 0u ||
        (saved_apb1enr & RCC_TIM3EN) != 0u ||
        (saved_apb2enr & RCC_ADC1EN) != 0u) {
        return F103_SRAM_AGENT_STATUS_RESOURCE_BUSY;
    }
    if (!known_clock_tree()) return F103_SRAM_AGENT_STATUS_CLOCK_UNKNOWN;
    if (!nvic_quiet()) return F103_SRAM_AGENT_STATUS_RESOURCE_BUSY;
    if (!system_interrupts_quiet()) return F103_SRAM_AGENT_STATUS_RESOURCE_BUSY;
    if (!active_vector_ready()) return F103_SRAM_AGENT_STATUS_VECTOR_INVALID;
    if (request->enable_dwt != 0u) {
        if (!dwt_start(saved_dwt)) return F103_SRAM_AGENT_STATUS_DWT_UNAVAILABLE;
        *dwt_started = 1u;
        result->flags |= F103_SRAM_AGENT_CHAIN_RESULT_DWT_ENABLED;
        result->dwt_read_overhead_cycles = measure_dwt_read_overhead();
    }

    MMIO_WRITE(RCC_AHBENR, saved_ahbenr | RCC_DMA1EN);
    MMIO_WRITE(RCC_APB1ENR, saved_apb1enr | RCC_TIM3EN);
    MMIO_WRITE(RCC_APB2ENR, saved_apb2enr | RCC_ADC1EN);
    (void)MMIO_READ(RCC_APB2ENR);

    chain_saved_state_t saved;
    save_chain_state(&saved);
    saved.ahbenr = saved_ahbenr;
    saved.apb1enr = saved_apb1enr;
    saved.apb2enr = saved_apb2enr;
    uint32_t status = check_claimable_state();
    if (status != F103_SRAM_AGENT_STATUS_OK) {
        MMIO_WRITE(RCC_AHBENR, saved_ahbenr);
        MMIO_WRITE(RCC_APB1ENR, saved_apb1enr);
        MMIO_WRITE(RCC_APB2ENR, saved_apb2enr);
        return status;
    }

    MMIO_WRITE(RCC_CFGR, (saved.cfgr & ~RCC_CFGR_ADCPRE_MASK) | (2u << 14));
    prepare_timer(request);
    status = prepare_adc(request);
    if (status != F103_SRAM_AGENT_STATUS_OK) {
        restore_chain_state(&saved);
        return status;
    }

    prepare_dma(result, request->conversion_count);
    active_result = result;
    active_done = 0u;
    active_timer_start = 0u;
    active_dwt = request->enable_dwt;
    MMIO_WRITE(NVIC_ISER0, 1u << DMA1_CHANNEL1_IRQ);
    MMIO_WRITE(DMA1_CHANNEL1, MMIO_READ(DMA1_CHANNEL1) | DMA_CCR_EN);
    data_barrier();
    if (request->enable_dwt != 0u) active_timer_start = cycle_count();
    MMIO_WRITE(TIM3_CR1, TIM_CR1_CEN);
    interrupt_barrier();
    irq_enable();

    uint32_t timer_window = request->timer_period_ticks *
        (request->timer_prescaler + 1u) * request->conversion_count;
    uint32_t poll_budget = CHAIN_TIMEOUT_BASE_POLLS + timer_window * 8u;
    while (active_done == 0u && poll_budget-- != 0u) {
#ifdef F103_RESIDENT_CHAIN_TEST
        f103_resident_chain_test_poll();
#endif
    }
    (void)irq_save_and_disable();
    if (active_done == 0u) {
        uint32_t dma_flags = MMIO_READ(DMA1_ISR) & DMA_ISR_CHANNEL1_MASK;
        result->dma_flags = dma_flags;
        status = (dma_flags & DMA_ISR_TEIF1) != 0u ?
            F103_SRAM_AGENT_STATUS_DMA_ERROR :
            (dma_flags & DMA_ISR_TCIF1) != 0u ? F103_SRAM_AGENT_STATUS_IRQ_TIMEOUT :
            F103_SRAM_AGENT_STATUS_ADC_TIMEOUT;
    } else {
        status = result->status;
    }
    MMIO_WRITE(TIM3_CR1, 0u);
    if (request->enable_dwt != 0u) {
        data_barrier();
        result->timer_start_to_completion_cycles = cycle_count() - active_timer_start;
    }
    result->transferred_count = request->conversion_count -
        MMIO_READ(DMA1_CHANNEL1 + 4u);
    int guards_valid = result->guard_before == 0xc36a9455u && result->guard_after == 0x5ca368aau;
    for (uint32_t index = request->conversion_count; index < F103_SRAM_AGENT_CHAIN_MAX_CONVERSIONS; ++index) {
        if (result->samples[index] != 0xcafeu) guards_valid = 0;
    }
    if (guards_valid) result->flags |= F103_SRAM_AGENT_CHAIN_RESULT_GUARDS_VERIFIED;
    else if (status == F103_SRAM_AGENT_STATUS_OK) status = F103_SRAM_AGENT_STATUS_GUARD_CORRUPT;
    if (status == F103_SRAM_AGENT_STATUS_OK &&
        result->transferred_count == request->conversion_count &&
        result->irq_count == 1u) {
        result->flags |= F103_SRAM_AGENT_CHAIN_RESULT_SEQUENCE_COUNT_VERIFIED;
        result->flags |= F103_SRAM_AGENT_CHAIN_RESULT_RAW_ADC_CODES;
    } else if (status == F103_SRAM_AGENT_STATUS_OK) {
        status = F103_SRAM_AGENT_STATUS_ADC_ERROR;
    }
    active_result = 0;
    active_done = 0u;
    restore_chain_state(&saved);
    return status;
}

uint32_t f103_sram_agent_run_internal_chain(const f103_sram_agent_chain_case_t *request,
                                             volatile f103_sram_agent_chain_result_t *result) {
    if (result == 0) return F103_SRAM_AGENT_STATUS_INVALID_CONFIG;
    clear_chain_result(result);
    uint32_t status = validate_chain_case(request);
    if (status != F103_SRAM_AGENT_STATUS_OK) {
        result->status = status;
        return status;
    }
    result->timer_prescaler = request->timer_prescaler;
    result->timer_period_ticks = request->timer_period_ticks;
    result->conversion_count = request->conversion_count;
    result->sample_time_code = request->sample_time_code;

    uint32_t prior_primask = irq_save_and_disable();
    if (exception_number() != 0u) {
        status = F103_SRAM_AGENT_STATUS_RESOURCE_BUSY;
    } else {
        dwt_saved_state_t saved_dwt;
        uint32_t dwt_started = 0u;
        status = run_chain_case(request, result, &saved_dwt, &dwt_started);
        if (dwt_started != 0u) dwt_restore(&saved_dwt);
    }
    irq_restore(prior_primask);
    result->status = status;
    return status;
}

void DMA1_Channel1_IRQHandler(void) {
    uint32_t flags = MMIO_READ(DMA1_ISR) & DMA_ISR_CHANNEL1_MASK;
    if (active_result == 0) {
        MMIO_WRITE(DMA1_IFCR, flags);
        return;
    }
    active_result->irq_count += 1u;
    active_result->dma_flags = flags;
    if (active_dwt != 0u && active_result->irq_count == 1u) {
        data_barrier();
        active_result->timer_start_to_first_irq_cycles = cycle_count() - active_timer_start;
    }
    MMIO_WRITE(TIM3_CR1, 0u);
    if ((flags & DMA_ISR_TEIF1) != 0u) {
        active_result->status = F103_SRAM_AGENT_STATUS_DMA_ERROR;
        active_done = 1u;
    } else if ((flags & DMA_ISR_TCIF1) != 0u && active_result->irq_count == 1u) {
        active_result->flags |= F103_SRAM_AGENT_CHAIN_RESULT_DMA_COMPLETE |
            F103_SRAM_AGENT_CHAIN_RESULT_IRQ_OBSERVED;
        active_result->status = F103_SRAM_AGENT_STATUS_OK;
        active_done = 1u;
    } else {
        active_result->status = F103_SRAM_AGENT_STATUS_IRQ_ERROR;
        active_done = 1u;
    }
    MMIO_WRITE(DMA1_IFCR, flags);
}

uint32_t f103_sram_agent_read_reset_flags(void) {
    return MMIO_READ(RCC_CSR);
}

#ifndef F103_RESIDENT_CHAIN_TEST
#define DWT_INSTRUCTION_BLOCK(name, length, instruction) \
    static uint32_t name##length(void) { \
        uint32_t value; \
        __asm volatile("movs r0, #0\n.rept " #length "\n" instruction "\n.endr\nmov %0, r0\n" \
            : "=&r"(value) :: "r0", "cc", "memory"); \
        return value; \
    }
DWT_INSTRUCTION_BLOCK(nop_block_, 0, "nop")
DWT_INSTRUCTION_BLOCK(nop_block_, 8, "nop")
DWT_INSTRUCTION_BLOCK(nop_block_, 16, "nop")
DWT_INSTRUCTION_BLOCK(nop_block_, 32, "nop")
DWT_INSTRUCTION_BLOCK(alu_block_, 0, "adds r0, #1")
DWT_INSTRUCTION_BLOCK(alu_block_, 8, "adds r0, #1")
DWT_INSTRUCTION_BLOCK(alu_block_, 16, "adds r0, #1")
DWT_INSTRUCTION_BLOCK(alu_block_, 32, "adds r0, #1")
#endif

uint32_t f103_sram_agent_run_dwt_instruction_pair_length(uint32_t length,
    volatile f103_sram_agent_dwt_pair_result_t *result) {
    if (result == 0) return F103_SRAM_AGENT_STATUS_INVALID_CONFIG;
    uint32_t index;
    switch (length) {
        case 0u: index = 0u; break;
        case 8u: index = 1u; break;
        case 16u: index = 2u; break;
        case 32u: index = 3u; break;
        default: return F103_SRAM_AGENT_STATUS_INVALID_CONFIG;
    }
#ifdef F103_RESIDENT_CHAIN_TEST
    (void)index;
#else
    static uint32_t (*const nop_blocks[])(void) = {nop_block_0, nop_block_8, nop_block_16, nop_block_32};
    static uint32_t (*const alu_blocks[])(void) = {alu_block_0, alu_block_8, alu_block_16, alu_block_32};
    uint32_t (*volatile nop_block)(void) = nop_blocks[index];
    uint32_t (*volatile alu_block)(void) = alu_blocks[index];
#endif
    result->status = F103_SRAM_AGENT_STATUS_NOT_RUN;
    result->flags = 0u;
    result->nop_result = 0u;
    result->alu_result = 0u;
    result->nop_cycles = 0u;
    result->alu_cycles = 0u;
    result->dwt_read_overhead_cycles = 0u;

    uint32_t prior_primask = irq_save_and_disable();
    dwt_saved_state_t saved_dwt;
    if (!dwt_start(&saved_dwt)) {
        irq_restore(prior_primask);
        result->status = F103_SRAM_AGENT_STATUS_DWT_UNAVAILABLE;
        return result->status;
    }
    result->dwt_read_overhead_cycles = measure_dwt_read_overhead();
    data_barrier();
    uint32_t start = cycle_count();
#ifdef F103_RESIDENT_CHAIN_TEST
    uint32_t nop_result = 0u;
    uint32_t alu_result = 0u;
    f103_resident_chain_test_instruction_pair(&nop_result, &alu_result);
    result->nop_result = nop_result;
#else
    result->nop_result = nop_block();
#endif
    data_barrier();
    uint32_t finish = cycle_count();
    result->nop_cycles = finish - start;

    data_barrier();
    start = cycle_count();
#ifdef F103_RESIDENT_CHAIN_TEST
    result->alu_result = alu_result;
#else
    result->alu_result = alu_block();
#endif
    data_barrier();
    finish = cycle_count();
    result->alu_cycles = finish - start;
    result->flags = F103_SRAM_AGENT_DWT_PAIR_RESULT_COMPLETED;
    dwt_restore(&saved_dwt);
    irq_restore(prior_primask);
    result->status = F103_SRAM_AGENT_STATUS_OK;
    return result->status;
}

uint32_t f103_sram_agent_run_dwt_instruction_pair(volatile f103_sram_agent_dwt_pair_result_t *result) {
    return f103_sram_agent_run_dwt_instruction_pair_length(16u, result);
}