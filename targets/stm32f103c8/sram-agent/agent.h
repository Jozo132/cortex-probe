#ifndef CORTEX_PROBE_STM32F103_SRAM_AGENT_H
#define CORTEX_PROBE_STM32F103_SRAM_AGENT_H

#include <stddef.h>
#include <stdint.h>

#define F103_SRAM_AGENT_COMPLETION_MAGIC 0x5352414du
#define F103_SRAM_AGENT_ABI_VERSION 1u
#define F103_SRAM_AGENT_MAILBOX_BYTES 512u
#define F103_SRAM_AGENT_MAILBOX_ADDRESS 0x20003e00u
#define F103_SRAM_AGENT_TEST_WORK_ADDRESS 0x20003000u
#define F103_SRAM_AGENT_STACK_TOP 0x20005000u

#define F103_SRAM_AGENT_MAX_CASES 8u
#define F103_SRAM_AGENT_MAX_WORDS 256u
#define F103_SRAM_AGENT_MAX_REPETITIONS 8u
#define F103_SRAM_AGENT_MAX_TIMER_TICKS 8192u

enum f103_sram_agent_mode {
    F103_SRAM_AGENT_MODE_DMA_PAIR = 1u,
    F103_SRAM_AGENT_MODE_TIM2_START_STOP = 2u,
    F103_SRAM_AGENT_MODE_INTERNAL_CHAIN = 3u,
    F103_SRAM_AGENT_MODE_DWT_PAIR = 4u
};

enum f103_sram_agent_seed_mode {
    F103_SRAM_AGENT_SEED_FIXED = 0u,
    F103_SRAM_AGENT_SEED_ROTATING = 1u
};

enum f103_sram_agent_state {
    F103_SRAM_AGENT_STATE_IDLE = 0u,
    F103_SRAM_AGENT_STATE_RUNNING = 1u,
    F103_SRAM_AGENT_STATE_COMPLETE = 2u,
    F103_SRAM_AGENT_STATE_FAILED = 3u
};

enum f103_sram_agent_status {
    F103_SRAM_AGENT_STATUS_OK = 0u,
    F103_SRAM_AGENT_STATUS_BAD_ABI = 1u,
    F103_SRAM_AGENT_STATUS_INVALID_CONFIG = 2u,
    F103_SRAM_AGENT_STATUS_LAYOUT_MISMATCH = 3u,
    F103_SRAM_AGENT_STATUS_CLOCK_UNKNOWN = 4u,
    F103_SRAM_AGENT_STATUS_DWT_UNAVAILABLE = 5u,
    F103_SRAM_AGENT_STATUS_RESOURCE_BUSY = 6u,
    F103_SRAM_AGENT_STATUS_DMA_TIMEOUT = 7u,
    F103_SRAM_AGENT_STATUS_DMA_ERROR = 8u,
    F103_SRAM_AGENT_STATUS_DATA_MISMATCH = 9u,
    F103_SRAM_AGENT_STATUS_GUARD_CORRUPT = 10u,
    F103_SRAM_AGENT_STATUS_TIMER_TIMEOUT = 11u,
    F103_SRAM_AGENT_STATUS_TIMER_ERROR = 12u,
    F103_SRAM_AGENT_STATUS_NOT_RUN = 13u,
    F103_SRAM_AGENT_STATUS_ADC_TIMEOUT = 14u,
    F103_SRAM_AGENT_STATUS_IRQ_TIMEOUT = 15u,
    F103_SRAM_AGENT_STATUS_ADC_ERROR = 16u,
    F103_SRAM_AGENT_STATUS_IRQ_ERROR = 17u,
    F103_SRAM_AGENT_STATUS_VECTOR_INVALID = 18u
};

enum f103_sram_agent_result_flags {
    F103_SRAM_AGENT_RESULT_FORWARD_COMPLETE = 1u << 0,
    F103_SRAM_AGENT_RESULT_REVERSE_COMPLETE = 1u << 1,
    F103_SRAM_AGENT_RESULT_DATA_VERIFIED = 1u << 2,
    F103_SRAM_AGENT_RESULT_GUARDS_VERIFIED = 1u << 3,
    F103_SRAM_AGENT_RESULT_TIMER_STARTED = 1u << 4,
    F103_SRAM_AGENT_RESULT_TIMER_STOPPED = 1u << 5,
    F103_SRAM_AGENT_RESULT_TIMER_ADVANCED = 1u << 6,
    F103_SRAM_AGENT_RESULT_TIMER_STABLE = 1u << 7
};

#define F103_SRAM_AGENT_CHAIN_MAX_CONVERSIONS 8u
#define F103_SRAM_AGENT_DMA1_CHANNEL1_IRQ 11u
#define F103_SRAM_AGENT_DMA1_CHANNEL1_VECTOR_INDEX 27u

enum f103_sram_agent_chain_result_flags {
    F103_SRAM_AGENT_CHAIN_RESULT_DMA_COMPLETE = 1u << 0,
    F103_SRAM_AGENT_CHAIN_RESULT_IRQ_OBSERVED = 1u << 1,
    F103_SRAM_AGENT_CHAIN_RESULT_SEQUENCE_COUNT_VERIFIED = 1u << 2,
    F103_SRAM_AGENT_CHAIN_RESULT_DWT_ENABLED = 1u << 3,
    F103_SRAM_AGENT_CHAIN_RESULT_RAW_ADC_CODES = 1u << 4,
    F103_SRAM_AGENT_CHAIN_RESULT_GUARDS_VERIFIED = 1u << 5
};

enum f103_sram_agent_dwt_pair_result_flags {
    F103_SRAM_AGENT_DWT_PAIR_RESULT_COMPLETED = 1u << 0
};

#define F103_SRAM_AGENT_RESET_PIN (UINT32_C(1) << 26)
#define F103_SRAM_AGENT_RESET_POWER (UINT32_C(1) << 27)
#define F103_SRAM_AGENT_RESET_SOFTWARE (UINT32_C(1) << 28)
#define F103_SRAM_AGENT_RESET_IWDG (UINT32_C(1) << 29)
#define F103_SRAM_AGENT_RESET_WWDG (UINT32_C(1) << 30)
#define F103_SRAM_AGENT_RESET_LOW_POWER (UINT32_C(1) << 31)

typedef struct {
    uint32_t timer_prescaler;
    uint32_t timer_period_ticks;
    uint32_t conversion_count;
    uint32_t sample_time_code;
    uint32_t enable_dwt;
} f103_sram_agent_chain_case_t;

typedef struct {
    uint32_t status;
    uint32_t flags;
    uint32_t timer_prescaler;
    uint32_t timer_period_ticks;
    uint32_t conversion_count;
    uint32_t sample_time_code;
    uint32_t transferred_count;
    uint32_t irq_count;
    uint32_t timer_start_to_first_irq_cycles;
    uint32_t timer_start_to_completion_cycles;
    uint32_t dwt_read_overhead_cycles;
    uint32_t dma_flags;
    uint32_t guard_before;
    uint16_t samples[F103_SRAM_AGENT_CHAIN_MAX_CONVERSIONS];
    uint32_t guard_after;
} f103_sram_agent_chain_result_t;

typedef struct {
    uint32_t status;
    uint32_t flags;
    uint32_t nop_result;
    uint32_t alu_result;
    uint32_t nop_cycles;
    uint32_t alu_cycles;
    uint32_t dwt_read_overhead_cycles;
} f103_sram_agent_dwt_pair_result_t;

typedef struct {
    uint32_t item_count;
    uint32_t repetitions;
} f103_sram_agent_case_t;

typedef struct {
    uint32_t effective_seed;
    uint32_t item_count;
    uint32_t repetitions;
    uint32_t status;
    uint32_t flags;
    uint32_t measurement_overhead_cycles;
    uint32_t primary_cycles;
    uint32_t secondary_cycles;
    uint32_t checksum_expected;
    uint32_t checksum_forward;
    uint32_t checksum_reverse;
    uint32_t timer_ticks;
} f103_sram_agent_result_t;

typedef struct {
    uint32_t guard_before;
    uint32_t words[F103_SRAM_AGENT_MAX_WORDS];
    uint32_t guard_at_count;
    uint32_t guard_after_capacity;
} f103_sram_agent_buffer_t;

typedef struct {
    f103_sram_agent_buffer_t source;
    f103_sram_agent_buffer_t destination;
} f103_sram_agent_work_t;

typedef struct {
    uint32_t completion_magic;
    uint32_t abi_version;
    uint32_t mailbox_bytes;
    uint32_t request_sequence;
    uint32_t state;
    uint32_t status;
    uint32_t mode;
    uint32_t seed;
    uint32_t seed_mode;
    uint32_t case_count;
    uint32_t hclk_hz;
    uint32_t prng_version;
    f103_sram_agent_case_t cases[F103_SRAM_AGENT_MAX_CASES];
    f103_sram_agent_result_t results[F103_SRAM_AGENT_MAX_CASES];
    uint32_t reserved[4];
} f103_sram_agent_mailbox_t;

_Static_assert(sizeof(f103_sram_agent_case_t) == 8u, "case ABI size");
_Static_assert(sizeof(f103_sram_agent_result_t) == 48u, "result ABI size");
_Static_assert(offsetof(f103_sram_agent_mailbox_t, cases) == 48u, "case ABI offset");
_Static_assert(offsetof(f103_sram_agent_mailbox_t, results) == 112u, "result ABI offset");
_Static_assert(sizeof(f103_sram_agent_mailbox_t) == F103_SRAM_AGENT_MAILBOX_BYTES, "mailbox ABI size");
_Static_assert(sizeof(f103_sram_agent_buffer_t) == 1036u, "work buffer layout");
_Static_assert(sizeof(f103_sram_agent_work_t) == 2072u, "work area size");

extern volatile f103_sram_agent_mailbox_t f103_sram_agent_mailbox;
extern volatile f103_sram_agent_work_t f103_sram_agent_work;

uint32_t f103_sram_agent_execute(volatile f103_sram_agent_mailbox_t *mailbox);
uint32_t f103_sram_agent_run_internal_chain(const f103_sram_agent_chain_case_t *request,
                                             volatile f103_sram_agent_chain_result_t *result);
uint32_t f103_sram_agent_read_reset_flags(void);
uint32_t f103_sram_agent_run_dwt_instruction_pair(
    volatile f103_sram_agent_dwt_pair_result_t *result);
uint32_t f103_sram_agent_run_dwt_instruction_pair_length(uint32_t length,
    volatile f103_sram_agent_dwt_pair_result_t *result);
void DMA1_Channel1_IRQHandler(void);

#endif