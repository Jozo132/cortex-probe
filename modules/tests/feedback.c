#include <stdint.h>
extern uint32_t _stack_top;
void Reset_Handler(void);
__attribute__((section(".isr_vector"), used))
static const uintptr_t vectors[] = {(uintptr_t)&_stack_top, (uintptr_t)Reset_Handler};
__attribute__((section(".mailbox")))
static volatile uint32_t mailbox[5];
#define REG(address) (*(volatile uint32_t *)(address))
#define INPUT REG(0x40010808u)
#define OUTPUT REG(0x4001080cu)

void Reset_Handler(void) {
    REG(0x40021018u) |= 4;
    REG(0x40010800u) = 0x44444422;
    uint32_t previous = 0;
    for (;;) {
        uint32_t sample = mailbox[0];
        if (sample == previous) continue;
        previous = sample;
#ifdef HEATER
        OUTPUT = (INPUT & 4) ? 0 : (sample % 4 < 3);
#else
        // Issue another pulse only when encoder feedback acknowledges
        // the previous edge. Stop after eight acknowledged increments.
        static const uint8_t gray[] = {0,1,3,2};
        uint32_t sent = mailbox[1];
        uint32_t step = !(sample & 1) && sent < 8 && ((INPUT >> 2) & 3) == gray[sent & 3];
        OUTPUT = 2 | step;
        mailbox[1] += step;
#endif
    }
}
