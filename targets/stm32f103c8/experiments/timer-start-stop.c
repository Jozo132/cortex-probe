#include <stdint.h>

#define REGISTER(address) (*(volatile uint32_t *)(address))
#define RCC_APB1ENR 0x4002101cu
#define TIM2 0x40000000u
#define TIM_CR1 0x00u
#define TIM_DIER 0x0cu
#define TIM_SR 0x10u
#define TIM_EGR 0x14u
#define TIM_CNT 0x24u
#define TIM_PSC 0x28u
#define TIM_ARR 0x2cu
#define TIM_CR1_CEN 1u
#define TIM_EGR_UG 1u

extern uint32_t _stack_top;
void Reset_Handler(void);

__attribute__((section(".isr_vector"), used))
static const uintptr_t vectors[] = { (uintptr_t)&_stack_top, (uintptr_t)Reset_Handler };

__attribute__((section(".mailbox")))
static volatile struct {
    uint32_t ready, valid, startReadback, counterAdvanced, stopReadback, stableStoppedRead;
} mailbox;

static void observation_window(void) {
    for (volatile uint32_t wait = 0; wait < 128; ++wait) {}
}

void Reset_Handler(void) {
    mailbox.ready = 0;
    mailbox.valid = 0;
    REGISTER(RCC_APB1ENR) |= 1u;
    (void)REGISTER(RCC_APB1ENR);
    REGISTER(TIM2 + TIM_CR1) = 0;
    REGISTER(TIM2 + TIM_DIER) = 0;
    REGISTER(TIM2 + TIM_SR) = 0;
    REGISTER(TIM2 + TIM_PSC) = 7u;
    REGISTER(TIM2 + TIM_ARR) = 0xffffu;
    REGISTER(TIM2 + TIM_EGR) = TIM_EGR_UG;
    REGISTER(TIM2 + TIM_CNT) = 0;
    REGISTER(TIM2 + TIM_CR1) = TIM_CR1_CEN;

    mailbox.startReadback = (REGISTER(TIM2 + TIM_CR1) & TIM_CR1_CEN) == TIM_CR1_CEN;
    uint32_t first = REGISTER(TIM2 + TIM_CNT);
    observation_window();
    uint32_t second = REGISTER(TIM2 + TIM_CNT);
    mailbox.counterAdvanced = first != second;
#ifndef TIM2_BASELINE
    REGISTER(TIM2 + TIM_CR1) = 0;
#endif
    mailbox.stopReadback = (REGISTER(TIM2 + TIM_CR1) & TIM_CR1_CEN) == 0;
    uint32_t stoppedFirst = REGISTER(TIM2 + TIM_CNT);
    observation_window();
    uint32_t stoppedSecond = REGISTER(TIM2 + TIM_CNT);
    mailbox.stableStoppedRead = stoppedFirst == stoppedSecond;
    mailbox.valid = 0xfu;
    mailbox.ready = 0x54494d32u;
    for (;;) {}
}