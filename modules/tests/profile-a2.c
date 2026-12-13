#include <stdint.h>

// Profile A2 qualification target. PA0, PA1 and PA4 source data.
// PA2 and PA3 are locked pull-down inputs for the full boot.
#define REG(a) (*(volatile uint32_t *)(a))
#define GPIOA 0x40010800u
#define TIM2  0x40000000u
#define IDR REG(GPIOA+8)
#define ODR REG(GPIOA+12)
#define LOCK REG(GPIOA+24)
extern uint32_t _stack_top;
void Reset_Handler(void);
__attribute__((section(".isr_vector"), used))
static const uintptr_t vectors[16] = {(uintptr_t)&_stack_top, (uintptr_t)Reset_Handler};
__attribute__((section(".mailbox")))
static volatile struct {
    uint32_t magic, request, completed, transitions, observed;
} box;

static uint16_t timer(void) { return REG(TIM2 + 0x24); }
static void wait_us(uint16_t us) {
    uint16_t start = timer();
    while ((uint16_t)(timer()-start) < us) {}
}
static void pulse(unsigned output, uint16_t high, uint16_t low) {
    ODR |= output;
    wait_us(high);
    ODR &= ~output;
    wait_us(low);
    ++box.transitions;
}
static void axis(void) {
    static const uint8_t gray[] = {0,1,3,2};
    ODR = 2;
    wait_us(30000);
    for (unsigned i=1; i<=8; ++i) {
        pulse(1,20000,20000);
        for (unsigned retry=0; retry<100; ++retry) {
            if (((IDR>>2)&3) == gray[i&3]) break;
            wait_us(1000);
        }
        if (((IDR>>2)&3) != gray[i&3]) return;
        ++box.observed;
    }
}
static void regulate(void) {
    for (unsigned tick=0; tick<100; ++tick) {
        if (IDR & 4) {
            ODR = 0;
            ++box.observed;
        } else ODR = tick % 4 < 3;
        if (ODR & 1) ++box.transitions;
        wait_us(10000);
    }
}
static int wait_level(unsigned high) {
    uint16_t start = timer();
    while (!!(IDR & 4) != high)
        if ((uint16_t)(timer()-start) >= 50000) return 0;
    return 1;
}
static void serial_test(void) {
    // PA1 sends 8N1 at nominal 4800. PA2 receives an inverted byte.
    ODR = 0;
    wait_us(206);
    for (unsigned i=0;i<8;++i) {
        ODR = ((0xa5u>>i)&1)*2;
        wait_us(206);
    }
    ODR = 2;
    if (!wait_level(0)) return;
    wait_us(310);
    for (unsigned i=0;i<8;++i) {
        box.observed |= ((IDR>>2)&1)<<i;
        wait_us(205);
    }
    if (IDR & 4) box.transitions = 1;
}
static void spi_test(void) {
    // PA0 sources a fixed high MISO, PA2 clock and PA3 MOSI are inputs.
    ODR = 1;
    for (unsigned i=0;i<8;++i) {
        if (!wait_level(1)) return;
        box.observed = (box.observed<<1) | ((IDR>>3)&1);
        ++box.transitions;
        if (!wait_level(0)) return;
    }
}
static void pwm_test(void) {
    if (!wait_level(0) || !wait_level(1)) return;
    uint16_t start = timer();
    if (!wait_level(0)) return;
    box.observed = (uint16_t)(timer()-start);
    if (!wait_level(1)) return;
    box.transitions = (uint16_t)(timer()-start);
}
void Reset_Handler(void) {
    box.magic = box.request = box.completed = 0;
    REG(0x40021018u) |= 4;
    REG(0x4002101cu) |= 1;
    ODR = 0;
    REG(GPIOA) = 0x44428822;
    LOCK = 0x1000c;
    LOCK = 12;
    LOCK = 0x1000c;
    (void)LOCK;
    if ((LOCK & 0x1000c) != 0x1000c) for (;;) {}
    REG(TIM2+0x28) = 7;
    REG(TIM2+0x2c) = 65535;
    REG(TIM2+0x14) = 1;
    REG(TIM2) = 1;
    box.magic = 0xa2cafe04;
    for (;;) {
        unsigned request = box.request;
        if (!request) continue;
        box.request = box.completed = box.transitions = box.observed = 0;
        ODR = request == 5 ? 2 : 0;
        for (unsigned i=0;i<5;++i) wait_us(40000);
        if (request == 1) {
            ODR = 2;
            wait_us(10000);
            for (unsigned i=0;i<6;++i) pulse(1,12000,25000);
        } else if (request == 2) {
            for (unsigned i=0;i<10;++i) pulse(16,3100,6900);
        } else if (request == 3) axis();
        else if (request == 4) regulate();
        else if (request == 5) serial_test();
        else if (request == 6) spi_test();
        else if (request == 7) pwm_test();
        ODR = request == 5 ? 2 : 0;
        box.completed = request;
    }
}
