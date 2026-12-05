#include <stdint.h>

/* Synthetic functional downstream scenario:
 * Standalone firmware configuring RCC, AFIO, and USART1 to receive 1 byte (0xA5)
 * on remapped PB7 (USART1_REMAP=1, 19200 baud @ 8 MHz HSI).
 * Baseline (-DBASELINE_BUG) omits AFIO_MAPR.USART1_REMAP=1; candidate sets it. */

#define REG32(addr) (*(volatile uint32_t *)(addr))
#define RCC_APB2ENR 0x40021018u
#define AFIO_MAPR   0x40010004u
#define GPIOA_LCKR  0x40010818u
#define GPIOB_LCKR  0x40010C18u
#define USART1_SR   0x40013800u
#define USART1_DR   0x40013804u
#define USART1_BRR  0x40013808u
#define USART1_CR1  0x4001380Cu
#define USART1_CR2  0x40013810u
#define USART1_CR3  0x40013814u
#define DEMCR       0xE000EDFCu
#define DWT_CTRL    0xE0001000u
#define DWT_CYCCNT  0xE0001004u

#define MAILBOX_ADDR 0x20003000u
#define MAGIC_DONE   0x44534631u /* "DSF1" */
#define EXPECTED_RX  0xA5u

extern uint32_t _stack_top;
void Reset_Handler(void);

__attribute__((section(".isr_vector"), used))
const uint32_t vectors[2] = { (uint32_t)(uintptr_t)&_stack_top, (uint32_t)(uintptr_t)Reset_Handler };

__attribute__((noreturn)) void Reset_Handler(void) {
    volatile uint32_t *mb = (volatile uint32_t *)MAILBOX_ADDR;
    mb[0] = 0u;
    REG32(DEMCR) |= (1u << 24u);
    REG32(DWT_CYCCNT) = 0u;
    REG32(DWT_CTRL) |= 1u;

    /* Enable AFIO + IOPA + IOPB + USART1 clocks */
    REG32(RCC_APB2ENR) |= (1u << 0u) | (1u << 2u) | (1u << 3u) | (1u << 14u);

    /* Lock all Profile A HIL pins (PA0..PA10, PB0/PB6..PB9) in default floating input mode */
    const uint32_t lckk = 1u << 16u;
    REG32(GPIOA_LCKR) = lckk | 0x07FFu; REG32(GPIOA_LCKR) = 0x07FFu; REG32(GPIOA_LCKR) = lckk | 0x07FFu; (void)REG32(GPIOA_LCKR);
    REG32(GPIOB_LCKR) = lckk | 0x03C1u; REG32(GPIOB_LCKR) = 0x03C1u; REG32(GPIOB_LCKR) = lckk | 0x03C1u; (void)REG32(GPIOB_LCKR);

#ifndef BASELINE_BUG
    /* Candidate fix: remap USART1_TX/RX to PB6/PB7 */
    REG32(AFIO_MAPR) = (REG32(AFIO_MAPR) & 0x00FFFFFFu) | (1u << 2u);
#endif

    REG32(USART1_CR1) = 0u;
    REG32(USART1_CR2) = 0u;
    REG32(USART1_CR3) = 0u;
    REG32(USART1_BRR) = 416u; /* 8 MHz / 416 ~= 19230 baud (52 us/bit) */
    REG32(USART1_CR1) = (1u << 13u) | (1u << 2u); /* UE | RE */
    (void)REG32(USART1_SR);
    (void)REG32(USART1_DR);

    /* Publish ready=1 so host/probe knows receiver is armed before driving PB7 */
    mb[1] = 1u;
    __asm__ volatile("dsb" ::: "memory");

    uint32_t start = REG32(DWT_CYCCNT);
    uint32_t limit = 16000u * 8u; /* 16 ms @ 8 MHz */
    uint32_t sr = 0u, got = 0u, rx = 0u;
    while ((REG32(DWT_CYCCNT) - start) < limit) {
        sr = REG32(USART1_SR);
        if (sr & (1u << 5u)) { /* RXNE */
            rx = REG32(USART1_DR) & 0xFFu;
            got = 1u;
            break;
        }
    }
    uint32_t elapsed = REG32(DWT_CYCCNT) - start;
    REG32(USART1_CR1) = 0u;

    uint32_t pass = (got == 1u && rx == EXPECTED_RX && (sr & 0x0Fu) == 0u) ? 1u : 0u;
    mb[2] = pass;          /* verdict: 1=PASS, 0=FAIL */
    mb[3] = got;           /* rx_got */
    mb[4] = rx;            /* rx_byte */
    mb[5] = sr;            /* usart_sr */
    mb[6] = elapsed;       /* wait_cycles */
    mb[7] = REG32(AFIO_MAPR) & (1u << 2u); /* remap_bit */
    __asm__ volatile("dsb" ::: "memory");
    mb[0] = MAGIC_DONE;

    for (;;) { __asm__ volatile("bkpt #0"); }
}
