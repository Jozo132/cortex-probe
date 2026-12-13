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
#include "../include/cnc_axis.h"

__attribute__((section(".mailbox")))
static volatile struct {
    uint32_t magic, request, ready, load, config;
    char line[48];
    int32_t command, feedback, peak;
    uint32_t pulses, errors, backlog, min_high, min_period, max_gap, transitions;
    uint32_t rises[256], edges[256];
} box;

static uint32_t time;
static uint32_t clock_us(void) {
    // Extend the free running 16-bit timer, sampled on every polling pass.
    uint16_t low = REG(TIM2 + 0x24);
    time += (uint16_t)(low - time);
    return time;
}
static void exercise(unsigned role) {
    trajectory m = {0};
    quadrature q = {0};
    drive d = {0};
    uint32_t previous = 0, last = 0, start = clock_us(), rise = 0;
    int peak = 0;
    unsigned width = box.config & 65535, trip = box.config >> 16;
    bool alarm = false;
    box.ready = box.pulses = box.errors = box.backlog = box.transitions = 0;
    box.command = box.feedback = box.peak = box.max_gap = 0;
    box.min_high = box.min_period = UINT32_MAX;
    if (role == 2) {
        char line[48];
        for (int i=0;i<47;++i) line[i] = box.line[i];
        line[47] = 0;
        if (!plan_line(&m,line,150000)) { box.ready = 3; return; }
    }
    // After an aborted move the previous encoder code may still be on
    // the receiver. Require a continuous low baseline before counting.
    uint32_t idle = start;
    for (;;) {
        uint32_t now = clock_us();
        if (box.request != role || now - start > 100000) {
            box.ready = 4;
            return;
        }
        if (IDR & 12) idle = now;
        if (now - idle >= 5000) break;
    }
    d.last = clock_us() - start;
    box.ready = 1;
    while (box.request == role) {
        uint32_t now = clock_us() - start;
        if (now > 3000000 || (box.pulses && now - rise > 100000)) break;
        if (role == 2 && now < m.start) continue;
        uint32_t sample = now;
        uint32_t in = (IDR >> 2) & 3;
        uint32_t pulse, ab;
        if (role == 2) {
            quadrature_sample(&q,in,4);
            pulse = pulse_output(&m,now,width);
            ODR = pulse;
            if ((previous ^ pulse) & 1) {
                now = clock_us() - start;
                if (pulse & 1) m.rise = now;
            }
            ab = in;
            int error = m.sent - (int32_t)q.position;
            if (error < 0) error = -error;
            if (error > peak) peak = error;
            if ((unsigned)error > trip) {
                alarm = true;
                m.moving = false; // complete the current high interval
            }
        } else {
            pulse = in;
            ab = drive_output(&d,in,now,box.load);
            ODR = ab;
        }
        if ((pulse & 1) && !(previous & 1)) {
            if (box.pulses && now - rise < box.min_period) box.min_period = now - rise;
            if (box.pulses < 256) box.rises[box.pulses] = now;
            ++box.pulses;
            rise = now;
        }
        if (!(pulse & 1) && (previous & 1) && now - rise < box.min_high) box.min_high = now - rise;
        if (ab != (previous >> 2)) {
            if (role == 1) now = clock_us() - start;
            if (box.transitions < 256) box.edges[box.transitions] = role == 2 ? sample : now;
            ++box.transitions;
        }
        previous = (ab << 2) | pulse;
        if (last && sample - last > box.max_gap) box.max_gap = sample - last;
        last = sample;
    }
    box.command = role == 2 ? m.sent : d.demand;
    box.feedback = role == 2 ? (int32_t)q.position : d.encoder;
    box.peak = role == 2 ? peak : d.peak;
    box.errors = q.errors | ((uint32_t)alarm << 31);
    box.backlog = m.late;
    box.ready = 2;
}

void Reset_Handler(void) {
    time = 0;
    box.magic = box.request = box.ready = 0;
    // HSI / 2 x 16, APB1 / 2. The timer clock is twice APB1.
    REG(0x40022000u) = 0x12; // prefetch, two flash wait states
    REG(0x40021004u) = (14u << 18) | (4u << 8);
    REG(0x40021000u) |= 1u << 24;
    while (!(REG(0x40021000u) & (1u << 25))) {}
    REG(0x40021004u) |= 2u;
    while ((REG(0x40021004u) & 12u) != 8u) {}
    REG(0x40021018u) |= 4;
    REG(0x4002101cu) |= 1;
    ODR = 0;
    REG(GPIOA) = 0x44428822;
    LOCK = 0x1000c;
    LOCK = 12;
    LOCK = 0x1000c;
    (void)LOCK;
    if ((LOCK & 0x1000c) != 0x1000c) for (;;) {}
    REG(TIM2+0x28) = 63;
    REG(TIM2+0x2c) = 65535;
    REG(TIM2+0x14) = 1;
    REG(TIM2) = 1;
    box.magic = 0xa2cafe08;
    for (;;) {
        unsigned role = box.request;
        if (role == 1 || role == 2) {
            exercise(role);
            while (box.request) {}
            ODR = 0;
        }
    }
}
