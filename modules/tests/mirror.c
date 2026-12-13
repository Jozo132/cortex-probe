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
    uint32_t rises[1024], edges[1024];
} box;

static uint32_t time;
static uint32_t clock_us(void) {
    // Extend the free running 16-bit timer, sampled on every polling pass.
    uint16_t low = REG(TIM2 + 0x24);
    time += (uint16_t)(low - time);
    return time;
}
#define DMA(n) (0x40020008u + 20u*((n)-1))
#define LEFT(n) REG(DMA(n)+4)
#define CCR(n) (TIM2+0x30u+4u*(n))
enum { CAPACITY = 1024 };
static volatile uint16_t rises[CAPACITY], falls[CAPACITY], compares[2*CAPACITY+1];

static void channel(unsigned n, unsigned cc, volatile uint16_t *data, unsigned count, bool output) {
    REG(DMA(n)) = 0;
    REG(0x40020004u) = 15u << (4*(n-1));
    LEFT(n) = count;
    REG(DMA(n)+8) = CCR(cc);
    REG(DMA(n)+12) = (uintptr_t)data;
    // High priority, halfword on both sides, increment memory only.
    REG(DMA(n)) = 0x2581u | (output ? 16 : 0);
}

static void record_rise(uint32_t stamp, uint32_t *previous) {
    if (box.pulses && stamp - *previous < box.min_period) box.min_period = stamp - *previous;
    box.rises[box.pulses++] = stamp;
    *previous = stamp;
}

static void exercise(unsigned role) {
    trajectory m = {0};
    quadrature q = {0};
    drive d = {0};
    uint32_t previous = 0, last = 0, start = clock_us(), rise = 0;
    int peak = 0;
    unsigned width = box.config & 65535, trip = box.config >> 16;
    unsigned n = 0;
    bool alarm = false, running = false;
    box.ready = box.pulses = box.errors = box.backlog = box.transitions = 0;
    box.command = box.feedback = box.peak = box.max_gap = 0;
    box.min_high = box.min_period = UINT32_MAX;
    if (role == 2) {
        char line[48];
        for (int i=0;i<47;++i) line[i] = box.line[i];
        line[47] = 0;
        if (!plan_line(&m,line,150000)) { box.ready = 3; return; }
        n = m.positive ? m.goal : -m.goal;
        if (n > CAPACITY || !width || width > 1000) { box.ready = 3; return; }
        unsigned previous_at = 0;
        for (unsigned i=0;i<n;++i) {
            unsigned at = crossing_us(i,n,m.duration);
            unsigned earliest = previous_at + (i ? 2*width : width);
            if (at < earliest) at = earliest;
            if (at - previous_at > 63000) { box.ready = 3; return; }
            unsigned due = (n*profile_q16(at,m.duration)+32768)>>16;
            if (due > i+1+m.late) m.late = due-i-1;
            box.rises[i] = m.start + at;
            compares[2*i] = start + m.start + at;
            compares[2*i+1] = compares[2*i] + width;
            previous_at = at;
        }
        compares[2*n] = compares[2*n-1] - 1; // park until disabled
    }
    uint32_t idle = start;
    for (;;) {
        uint32_t now = clock_us();
        if (box.request != role || now - start > 120000) { box.ready = 4; return; }
        if (IDR & 12) idle = now;
        if (now - idle >= 5000) break;
    }
    if (role == 1) {
        // PA2 TI3, direct rising and indirect falling input captures.
        REG(TIM2+0x1c) = 0x0201;
        channel(1,3,rises,CAPACITY,false);
        channel(7,4,falls,CAPACITY,false);
        REG(TIM2+0x10) = 0;
        REG(TIM2+12) = (1u<<11) | (1u<<12);
        REG(TIM2+0x20) = 0x3100;
    }
    d.last = clock_us() - start;
    box.ready = 1;
    while (box.request == role) {
        uint32_t now = clock_us() - start;
        if (now > 3000000 || (box.pulses && now >= rise && now - rise > 170000)) break;
        if (role == 2 && now < m.start-1000) continue;
        uint32_t sample = now;
        uint32_t in = (IDR >> 2) & 3;
        uint32_t ab;
        if (role == 2) {
            if (!running && !box.pulses) {
                // TIM2 CH1 toggles PA0. Each match loads the next deadline.
                ODR = m.positive ? 2 : 0;
                REG(TIM2+0x18) = 4u<<4;
                REG(CCR(1)) = compares[0];
                REG(TIM2+0x20) = 1;
                REG(GPIOA) = 0x4442882b;
                channel(5,1,compares+1,2*n,true);
                REG(TIM2+0x10) = 0;
                REG(TIM2+12) = 1u<<9;
                REG(TIM2+0x18) = 3u<<4;
                running = true;
            }
            quadrature_sample(&q,in,4);
            ab = in;
            if (running) {
                unsigned matches = 2*n - LEFT(5);
                unsigned count = (matches+1)/2;
                while (box.pulses < count) {
                    unsigned stamp = box.rises[box.pulses];
                    record_rise(stamp,&rise);
                }
                m.sent = m.positive ? (int)count : -(int)count;
                int error = m.sent - (int32_t)q.position;
                if (error < 0) error = -error;
                if (error > peak) peak = error;
                if ((unsigned)error > trip) alarm = true;
                if (matches == 2*n || (alarm && !(matches&1))) {
                    REG(TIM2+0x18) = 4u<<4;
                    REG(TIM2+12) = 0;
                    REG(DMA(5)) = 0;
                    box.min_high = width;
                    running = false;
                }
            }
        } else {
            unsigned count = CAPACITY - LEFT(1);
            while (box.pulses < count) {
                uint16_t stamp = rises[box.pulses];
                // Extend past TIM2 rollover against the current local epoch.
                uint32_t at = now + (int16_t)(stamp - (start + now));
                record_rise(at,&rise);
                d.demand += (in & 2) ? 1 : -1;
            }
            ab = drive_output(&d,0,now,box.load);
            ODR = ab;
        }
        if (ab != previous) {
            if (role == 1) now = clock_us() - start;
            if (box.transitions < CAPACITY) box.edges[box.transitions] = (ab << 30) | (role == 2 ? sample : now);
            ++box.transitions;
        }
        previous = ab;
        if (last && sample - last > box.max_gap) box.max_gap = sample - last;
        last = sample;
    }
    REG(TIM2+12) = REG(TIM2+0x20) = 0;
    REG(DMA(1)) = REG(DMA(5)) = REG(DMA(7)) = 0;
    if (role == 1) {
        if (CAPACITY-LEFT(7) != box.pulses || !LEFT(1) || (REG(TIM2+0x10) & 0x1800)) ++q.errors;
        for (unsigned i=0; i<box.pulses; ++i) {
            unsigned high = (uint16_t)(falls[i]-rises[i]);
            if (high < box.min_high) box.min_high = high;
        }
    } else {
        REG(GPIOA) = 0x44428822;
        if (running) ++q.errors;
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
    REG(0x40021014u) |= 1;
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
    box.magic = 0xa2cafe0b;
    for (;;) {
        unsigned role = box.request;
        if (role == 1 || role == 2) {
            exercise(role);
            while (box.request) {}
            ODR = 0;
        }
    }
}
