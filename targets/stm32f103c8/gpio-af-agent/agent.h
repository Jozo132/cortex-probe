#ifndef CORTEX_PROBE_GPIO_AF_AGENT_H
#define CORTEX_PROBE_GPIO_AF_AGENT_H

#include <stdint.h>

#define GAF_MAGIC 0x47414631u
#define GAF_ABI_VERSION 1u
#define GAF_MAX_CASES 64u

#define GAF_MAILBOX_ADDR 0x20003000u
#define GAF_CASES_ADDR   0x20003040u
#define GAF_RESULTS_ADDR 0x20003840u

enum gaf_op {
    GAF_OP_NOP = 0u,
    GAF_OP_GPIO_MODE = 1u,
    GAF_OP_GPIO_LOCK = 2u,
    GAF_OP_EXTI_ROUTE = 3u,
    GAF_OP_TIM_OC = 4u,
    GAF_OP_TIM_IC_ETR = 5u,
    GAF_OP_USART_TX_CK = 6u,
    GAF_OP_USART_RX_RTS = 7u,
    GAF_OP_SPI1_XFER = 8u,
    GAF_OP_I2C1_PROBE = 9u,
    GAF_OP_ADC_SCAN_DMA = 10u,
    GAF_OP_RCC_MCO = 11u
};

enum gaf_status {
    GAF_STATUS_OK = 0u,
    GAF_STATUS_INVALID = 1u,
    GAF_STATUS_TIMEOUT = 2u,
    GAF_STATUS_LOCKED = 3u,
    GAF_STATUS_BUS_LOW = 4u
};

typedef struct {
    uint32_t magic;
    uint32_t abi_version;
    uint32_t sequence;
    uint32_t ack;
    uint32_t status;
    uint32_t case_count;
    uint32_t batch_flags;
    uint32_t dwt_overhead;
    uint32_t batch_start_cycles;
    uint32_t batch_end_cycles;
    uint32_t result_checksum;
    uint32_t reserved[5];
} gaf_mailbox_t;

typedef struct {
    uint32_t op;
    uint32_t route;
    uint32_t p0;
    uint32_t p1;
    uint32_t p2;
    uint32_t p3;
    uint32_t expect_mask;
    uint32_t seed;
} gaf_case_t;

typedef struct {
    uint32_t status;
    uint32_t flags;
    uint32_t val0;
    uint32_t val1;
    uint32_t val2;
    uint32_t val3;
    uint32_t dwt_cycles;
    uint32_t checksum;
} gaf_result_t;

_Static_assert(sizeof(gaf_mailbox_t) == 64u, "mailbox size");
_Static_assert(sizeof(gaf_case_t) == 32u, "case size");
_Static_assert(sizeof(gaf_result_t) == 32u, "result size");

#endif
