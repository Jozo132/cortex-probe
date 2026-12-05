#include <stdint.h>

#define REGISTER(address) (*(volatile uint32_t *)(address))
#define ADC1 0x40012400u
#define ADC_CONFIG 0x009e0001u

extern uint32_t _stack_top;
void Reset_Handler(void);

__attribute__((section(".isr_vector"), used))
static const uintptr_t vectors[] = { (uintptr_t)&_stack_top, (uintptr_t)Reset_Handler };

__attribute__((section(".mailbox")))
static volatile struct {
    uint32_t ready, valid, boot, sample, count;
} mailbox;

void Reset_Handler(void) {
    mailbox.ready = 0;
    mailbox.boot = 1;
    mailbox.valid = 1;
    REGISTER(0x40021018u) |= 1u << 9;
    (void)REGISTER(0x40021018u);
    REGISTER(ADC1 + 8) = ADC_CONFIG;
    for (volatile unsigned startup = 0; startup < 160; ++startup) {}
    REGISTER(ADC1 + 8) = ADC_CONFIG | (1u << 3);
    while (REGISTER(ADC1 + 8) & (1u << 3)) {}
    REGISTER(ADC1 + 8) = ADC_CONFIG | (1u << 2);
    while (REGISTER(ADC1 + 8) & (1u << 2)) {}
    REGISTER(ADC1 + 12) = 7u << 18 | 7u << 21;
#ifdef VERDICT_UNRELATED_REGRESSION
    REGISTER(ADC1 + 0x34) = 16;
#else
    REGISTER(ADC1 + 0x34) = 17;
#endif
    REGISTER(ADC1 + 8) = ADC_CONFIG | (1u << 22);
    while (!(REGISTER(ADC1) & 2u)) {}
    mailbox.sample = REGISTER(ADC1 + 0x4c) & 0xfffu;
    mailbox.count = 1;
#ifdef VERDICT_BASELINE_DIFFERENCE
    mailbox.boot = 0;
#endif
    mailbox.valid = 7;
#ifndef VERDICT_INCOMPLETE
    mailbox.ready = 0x41444331u;
#endif
    for (;;) {}
}