#include <stdint.h>

/* Synthetic timing-sensitive downstream scenario:
 * Standalone firmware transferring a 256-byte telemetry block in SRAM via DMA1_Ch1
 * (MEM2MEM) while polling DMA1_ISR under a 1,000-cycle (125 us @ 8 MHz HSI) deadline.
 * Baseline (-DBASELINE_BUG) uses 8-bit transfers (CNDTR=256, ~1,620 cycles -> FAIL).
 * Candidate uses 32-bit word transfers (CNDTR=64, ~430 cycles -> PASS). */

#define REG32(addr) (*(volatile uint32_t *)(addr))
#define RCC_AHBENR  0x40021014u
#define DMA1_ISR    0x40020000u
#define DMA1_IFCR   0x40020004u
#define DMA1_CCR1   0x40020008u
#define DMA1_CNDTR1 0x4002000Cu
#define DMA1_CPAR1  0x40020010u
#define DMA1_CMAR1  0x40020014u
#define DEMCR       0xE000EDFCu
#define DWT_CTRL    0xE0001000u
#define DWT_CYCCNT  0xE0001004u

#define SRC_ADDR     0x20002000u
#define DST_ADDR     0x20002400u
#define MAILBOX_ADDR 0x20003000u
#define MAGIC_DONE   0x44535431u /* "DST1" */
#define DEADLINE_CYC 1000u
#define BYTES_LEN    256u

extern uint32_t _stack_top;
void Reset_Handler(void);

__attribute__((section(".isr_vector"), used))
const uint32_t vectors[2] = { (uint32_t)(uintptr_t)&_stack_top, (uint32_t)(uintptr_t)Reset_Handler };

static uint32_t fnv1a_bytes(const volatile uint8_t *p, uint32_t n) {
    uint32_t h = 2166136261u;
    for (uint32_t i = 0; i < n; ++i) {
        h ^= p[i];
        h *= 16777619u;
    }
    return h;
}

__attribute__((noreturn)) void Reset_Handler(void) {
    volatile uint32_t *mb = (volatile uint32_t *)MAILBOX_ADDR;
    mb[0] = 0u;
    REG32(DEMCR) |= (1u << 24u);
    REG32(DWT_CYCCNT) = 0u;
    REG32(DWT_CTRL) |= 1u;

    uint32_t ov0 = REG32(DWT_CYCCNT);
    uint32_t ov1 = REG32(DWT_CYCCNT);
    uint32_t dwt_overhead = ov1 - ov0;

    volatile uint8_t *src = (volatile uint8_t *)SRC_ADDR;
    volatile uint8_t *dst = (volatile uint8_t *)DST_ADDR;
    uint32_t s = 0x12345678u;
    for (uint32_t i = 0; i < BYTES_LEN; ++i) {
        s ^= s << 13u; s ^= s >> 17u; s ^= s << 5u;
        src[i] = (uint8_t)(s & 0xFFu);
        dst[i] = 0xAAu;
    }
    uint32_t expect_hash = fnv1a_bytes(src, BYTES_LEN);

    REG32(RCC_AHBENR) |= 1u; /* DMA1EN */
    REG32(DMA1_CCR1) = 0u;
    REG32(DMA1_IFCR) = 0x0Fu;
    REG32(DMA1_CPAR1) = SRC_ADDR;
    REG32(DMA1_CMAR1) = DST_ADDR;

#ifdef BASELINE_BUG
    /* Baseline: 8-bit byte transfers (CNDTR=256) */
    uint32_t count = BYTES_LEN;
    uint32_t ccr = (1u << 14u) | (1u << 7u) | (1u << 6u) | 1u; /* MEM2MEM | MINC | PINC | EN (8-bit) */
    uint32_t width_bits = 8u;
#else
    /* Candidate fix: 32-bit word transfers (CNDTR=64) */
    uint32_t count = BYTES_LEN / 4u;
    uint32_t ccr = (1u << 14u) | (2u << 10u) | (2u << 8u) | (1u << 7u) | (1u << 6u) | 1u; /* 32-bit */
    uint32_t width_bits = 32u;
#endif
    REG32(DMA1_CNDTR1) = count;

    uint32_t t0 = REG32(DWT_CYCCNT);
    REG32(DMA1_CCR1) = ccr;
    while (!(REG32(DMA1_ISR) & 2u)) { } /* wait TCIF1 */
    uint32_t t1 = REG32(DWT_CYCCNT);
    uint32_t elapsed = t1 - t0;

    uint32_t isr = REG32(DMA1_ISR) & 0x0Fu;
    REG32(DMA1_CCR1) = 0u;
    REG32(DMA1_IFCR) = 0x0Fu;

    uint32_t actual_hash = fnv1a_bytes(dst, BYTES_LEN);
    uint32_t data_ok = (actual_hash == expect_hash) ? 1u : 0u;
    uint32_t deadline_met = (elapsed <= DEADLINE_CYC) ? 1u : 0u;
    uint32_t pass = (data_ok && deadline_met) ? 1u : 0u;

    mb[1] = pass;          /* verdict: 1=PASS, 0=FAIL */
    mb[2] = data_ok;       /* data_verified */
    mb[3] = deadline_met;  /* deadline_met */
    mb[4] = elapsed;       /* raw DWT cycles */
    mb[5] = dwt_overhead;  /* raw DWT read overhead */
    mb[6] = DEADLINE_CYC;  /* configured deadline */
    mb[7] = width_bits;    /* 8 or 32 */
    mb[8] = count;         /* 256 or 64 */
    mb[9] = isr;           /* DMA1_ISR flags */
    mb[10] = actual_hash;
    mb[11] = expect_hash;
    __asm__ volatile("dsb" ::: "memory");
    mb[0] = MAGIC_DONE;

    for (;;) { __asm__ volatile("bkpt #0"); }
}
