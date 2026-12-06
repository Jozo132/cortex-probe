#include <stdint.h>

#define REG(address) (*(volatile uint32_t *)(uintptr_t)(address))
#define TIM1 UINT32_C(0x40012c00)
#define TIM(offset) REG(TIM1 + (offset))
#define CLOCK REG(0xe0001004)

enum { HZ = 8000000, MAX_FRAMES = 32, ARPE = 128, CEN = 1, DOWN = 16, CENTER = 96, MOE = 32768 };
enum { OK, INVALID, WAIT_TIMEOUT, NO_CLOCK, MISSED_PRELOAD, WRONG_BOUNDARY };
#if defined(CARRIER_VIRTUAL_PB1) || defined(CARRIER_PROFILE_A2_PB1)
enum { PB_LOCK_MASK = 3, PB_MODE_MASK = 0xff, PB_OUTPUT_MODE = 0xaa, CC_ENABLE = 0x555 };
#else
enum { PB_LOCK_MASK = 1, PB_MODE_MASK = 0xf, PB_OUTPUT_MODE = 0xa, CC_ENABLE = 0x155 };
#endif

static volatile struct {
    uint32_t completion, center, top, dtg, frames, ready, go, status, clock_hz, emitted;
    uint16_t compare[MAX_FRAMES][3];
    uint32_t boundary_ticks[MAX_FRAMES];
} mailbox __attribute__((section(".agent_result")));
_Static_assert(sizeof mailbox <= 512, "Carrier fixture mailbox exceeds SRAM runner result window");

extern uint32_t _agent_stack_top;
void Agent_Reset_Handler(void);

__attribute__((section(".isr_vector"), used))
static const uintptr_t vectors[] = {(uintptr_t)&_agent_stack_top, (uintptr_t)Agent_Reset_Handler};

static void preload(unsigned frame) {
    for (unsigned phase = 0; phase < 3; ++phase) TIM(52 + 4 * phase) = mailbox.compare[frame][phase];
}

static void run(void) {
    unsigned center = mailbox.center, top = mailbox.top, dtg = mailbox.dtg, frames = mailbox.frames;
    if (center > 1 || top < (center ? 200u : 399u) || top > 8000 || dtg > 255 || !frames || frames > MAX_FRAMES) {
        mailbox.status = INVALID;
        return;
    }
    for (unsigned frame = 0; frame < frames; ++frame)
        for (unsigned phase = 0; phase < 3; ++phase)
            if (mailbox.compare[frame][phase] > top + !center) { mailbox.status = INVALID; return; }

    REG(0xe000edfc) |= 1u << 24;
    REG(0xe0001000) |= 1u;
    CLOCK = 0;
    __asm volatile("nop; nop; nop");
    if (!CLOCK) { mailbox.status = NO_CLOCK; return; }
    mailbox.clock_hz = HZ;

    REG(0x40021018) |= 0x805u | (1u << 3);
    uint32_t lock_a = REG(0x40010818), lock_b = REG(0x40010c18);
    if (((lock_a & 0x10000u) && (lock_a & 0x780u)) || ((lock_b & 0x10000u) && (lock_b & PB_LOCK_MASK))) {
        mailbox.status = INVALID;
        return;
    }
    REG(0x4002100c) |= 1u << 11;
    REG(0x4002100c) &= ~(1u << 11);
    const uint32_t mapr = REG(0x40010004);
    REG(0x40010004) = (mapr & ~UINT32_C(0x070000c0)) | UINT32_C(0x02000040);

    const uint32_t pa_low = REG(0x40010800), pa_high = REG(0x40010804), pb_low = REG(0x40010c00);
    const uint32_t control = ARPE | (center ? CENTER : 0);
    TIM(0) = control;
    TIM(24) = center ? 0x7878 : 0x6868;
    TIM(28) = center ? 0x78 : 0x68;
    TIM(32) = CC_ENABLE;
    TIM(40) = 0;
    TIM(44) = top;
    TIM(48) = 0;
    TIM(68) = dtg;
    preload(0);
    TIM(20) = 1;
    TIM(16) = 0;
    if (!center && frames > 1) preload(1);

    mailbox.ready = 1;
    uint32_t deadline = CLOCK + HZ;
    while (!mailbox.go) {
        if ((int32_t)(CLOCK - deadline) >= 0) { mailbox.status = WAIT_TIMEOUT; return; }
    }
    REG(0x40010800) = (pa_low & UINT32_C(0x0fffffff)) | UINT32_C(0xa0000000);
    REG(0x40010804) = (pa_high & ~UINT32_C(0xfff)) | UINT32_C(0xaaa);
    REG(0x40010c00) = (pb_low & ~(uint32_t)PB_MODE_MASK) | PB_OUTPUT_MODE;
    TIM(68) = MOE | dtg;
    const uint32_t epoch = CLOCK;
    TIM(0) = control | CEN;

    const uint32_t budget = center ? 2 * top : top + 1;
    for (unsigned frame = 0; frame < frames; ++frame) {
        deadline = CLOCK + 2 * budget;
        if (center) {
            while (!(TIM(16) & 1)) {
                if ((int32_t)(CLOCK - deadline) >= 0) { mailbox.status = WAIT_TIMEOUT; goto release; }
            }
            TIM(16) = 0;
            if (!(TIM(0) & DOWN) || TIM(36) < top / 2) { mailbox.status = WRONG_BOUNDARY; goto release; }
            if (frame + 1 < frames) preload(frame + 1);
            if (TIM(16) & 1) { mailbox.status = MISSED_PRELOAD; goto release; }
        }
        while (!(TIM(16) & 1)) {
            if ((int32_t)(CLOCK - deadline) >= 0) { mailbox.status = WAIT_TIMEOUT; goto release; }
        }
        TIM(16) = 0;
        mailbox.boundary_ticks[frame] = CLOCK - epoch;
        if ((center && (TIM(0) & DOWN)) || TIM(36) >= budget / 2) {
            mailbox.status = WRONG_BOUNDARY;
            goto release;
        }
        ++mailbox.emitted;
        if (!center && frame + 2 < frames) {
            preload(frame + 2);
            if (TIM(16) & 1) { mailbox.status = MISSED_PRELOAD; goto release; }
        }
    }
release:
    TIM(68) = dtg;
    TIM(0) = control;
    REG(0x40010800) = pa_low;
    REG(0x40010804) = pa_high;
    REG(0x40010c00) = pb_low;
}

void Agent_Reset_Handler(void) {
    __asm volatile("cpsid i" ::: "memory");
    run();
    __asm volatile("dmb" ::: "memory");
    mailbox.completion = UINT32_C(0x4d4f544e);
    for (;;) __asm volatile("nop");
}