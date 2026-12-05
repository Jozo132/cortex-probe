#include <stdint.h>

#define REGISTER(address) (*(volatile uint32_t *)(address))
#define RCC_APB1ENR 0x4002103cu
#define TIM3 0x40000400u
#define TIM_CR1 0x00u
#define TIM_SR 0x10u
#define TIM_EGR 0x14u
#define TIM_CNT 0x24u
#define TIM_PSC 0x28u
#define TIM_ARR 0x2cu
#define TIM_CR1_CEN 1u
#define TIM_CR1_OPM (1u << 3)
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
    for (volatile uint32_t wait = 0; wait < 256; ++wait) {}
}

void Reset_Handler(void) {
    mailbox.ready = 0;
    mailbox.valid = 0;
    REGISTER(RCC_APB1ENR) |= 1u << 1;
    (void)REGISTER(RCC_APB1ENR);
    REGISTER(TIM3 + TIM_CR1) = 0;
    REGISTER(TIM3 + TIM_SR) = 0;
    REGISTER(TIM3 + TIM_PSC) = 7u;
    REGISTER(TIM3 + TIM_ARR) = 0xffffu;
    REGISTER(TIM3 + TIM_EGR) = TIM_EGR_UG;
    REGISTER(TIM3 + TIM_CNT) = 0;
#ifdef STM32C011_BASELINE
    REGISTER(TIM3 + TIM_CR1) = TIM_CR1_OPM;
#else
    REGISTER(TIM3 + TIM_CR1) = TIM_CR1_OPM | TIM_CR1_CEN;
#endif

    mailbox.startReadback = (REGISTER(TIM3 + TIM_CR1) & TIM_CR1_CEN) == TIM_CR1_CEN;
    uint32_t first = REGISTER(TIM3 + TIM_CNT);
    observation_window();
    uint32_t second = REGISTER(TIM3 + TIM_CNT);
    mailbox.counterAdvanced = first != second;

    while (REGISTER(TIM3 + TIM_CR1) & TIM_CR1_CEN) {}
    mailbox.stopReadback = (REGISTER(TIM3 + TIM_CR1) & TIM_CR1_CEN) == 0;
    uint32_t stoppedFirst = REGISTER(TIM3 + TIM_CNT);
    observation_window();
    uint32_t stoppedSecond = REGISTER(TIM3 + TIM_CNT);
    mailbox.stableStoppedRead = stoppedFirst == stoppedSecond;
    mailbox.valid = 0xfu;
    mailbox.ready = 0x54494d33u;
    for (;;) {}
}