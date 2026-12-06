#include <stdint.h>

#define REG(address) (*(volatile uint32_t *)(uintptr_t)(address))
#define GPIOA UINT32_C(0x40010800)
#define RCC_APB1ENR REG(0x4002101c)
#define RCC_APB2ENR REG(0x40021018)
#define CLOCK REG(0xe0001004)

enum { STEP = 1u << 2, DIR = 1u << 3, LIMIT = 32, SEGMENTS = 3, HZ = 8000000 };
enum { OK, INVALID_REQUEST, ARM_TIMEOUT, CLOCK_UNAVAILABLE };

static volatile struct {
    uint32_t completion, seed, period, pair;
    uint32_t status, clock_hz, emitted, observed, invalid, missing, max_poll_cycles, initial_edges;
    int32_t commanded[SEGMENTS], position[SEGMENTS];
    uint32_t latency[LIMIT];
} mailbox __attribute__((section(".agent_result")));

extern uint32_t _agent_stack_top;
void Agent_Reset_Handler(void);

__attribute__((section(".isr_vector"), used))
static const uintptr_t vectors[] = {(uintptr_t)&_agent_stack_top, (uintptr_t)Agent_Reset_Handler};

typedef struct {
    uint32_t pin, previous, last_poll, emitted, observed, invalid, missing, max_gap;
    uint32_t sent[LIMIT];
} trace;

static uint32_t levels(uint32_t pin) {
    return (REG(GPIOA + 8) >> pin) & 3u;
}

static void sample(trace *state) {
    uint32_t code = levels(state->pin);
    uint32_t now = CLOCK;
    uint32_t gap = now - state->last_poll;
    if (gap > state->max_gap) state->max_gap = gap;
    state->last_poll = now;
    if (code == state->previous) return;
    if ((code ^ state->previous) == 3u) ++state->invalid;
    state->previous = code;
    uint32_t edge = state->observed++;
    if (!(edge & 3u)) {
        uint32_t index = edge >> 2;
        if (index < state->emitted && index < LIMIT) mailbox.latency[index] = now - state->sent[index];
        else ++state->missing;
    }
}

static void until(trace *state, uint32_t deadline) {
    while ((int32_t)(CLOCK - deadline) < 0) sample(state);
}

static uint32_t counter_config(uint32_t pair) {
    RCC_APB2ENR |= 5u;
    RCC_APB1ENR |= 1u << pair;
    uint32_t tim = UINT32_C(0x40000000) + (pair << 10);
    REG(tim) = 0;
    REG(tim + 4) = 0;
    REG(tim + 8) = 3;
    REG(tim + 12) = 0;
    REG(tim + 32) = 0;
    REG(tim + 24) = 0x101;
    REG(tim + 40) = 0;
    REG(tim + 44) = 0xffff;
    REG(tim + 20) = 1;
    REG(tim + 32) = 0x11;
    REG(tim) = 1;
    return tim;
}

static void run(void) {
    uint32_t seed = mailbox.seed, period = mailbox.period, pair = mailbox.pair;
    if (!seed || pair > 1 || period < 128 || period > 160000) { mailbox.status = INVALID_REQUEST; return; }
    REG(0xe000edfc) |= 1u << 24;
    REG(0xe0001000) |= 1u;
    CLOCK = 0;
    __asm volatile("nop; nop; nop");
    if (!CLOCK) { mailbox.status = CLOCK_UNAVAILABLE; return; }
    mailbox.clock_hz = HZ;
    uint32_t tim = counter_config(pair);
    REG(GPIOA + 16) = 0xc3u | ((STEP | DIR) << 16);
    REG(GPIOA) = 0x88442288u;
    const uint32_t lock = 0x100c3u;
    REG(GPIOA + 24) = lock;
    REG(GPIOA + 24) = lock & 0xffffu;
    REG(GPIOA + 24) = lock;
    (void)REG(GPIOA + 24);
    (void)REG(GPIOA + 24);
    uint32_t pin = pair ? 6 : 0;
    uint32_t deadline = CLOCK + HZ;
    unsigned previous = 3;
    for (;;) {
        unsigned code = levels(pin);
        if (code == 0) break;
        if (code != previous) ++mailbox.initial_edges;
        previous = code;
        if ((int32_t)(CLOCK - deadline) >= 0) {
            REG(GPIOA) = 0x88444488u;
            REG(tim) = 0;
            mailbox.status = ARM_TIMEOUT;
            return;
        }
    }
    REG(tim + 36) = 0;
    trace state;
    state.pin = pin;
    state.previous = 0;
    state.last_poll = CLOCK;
    state.emitted = state.observed = state.invalid = state.missing = state.max_gap = 0;
    until(&state, CLOCK + 4000);
    mailbox.initial_edges += state.observed;
    int32_t position = 0;
    for (unsigned segment = 0; segment < SEGMENTS; ++segment) {
        seed ^= seed << 13;
        seed ^= seed >> 17;
        seed ^= seed << 5;
        uint32_t count = (segment == 0 ? 9u : segment == 1 ? 3u : 6u) + (seed & 3u);
        REG(GPIOA + 16) = segment == 1 ? DIR << 16 : DIR;
        uint32_t next = CLOCK + 4000;
        for (uint32_t step = 0; step < count; ++step) {
            until(&state, next);
            REG(GPIOA + 16) = STEP;
            state.sent[state.emitted++] = CLOCK;
            until(&state, next + period / 2);
            REG(GPIOA + 16) = STEP << 16;
            next += period;
        }
        until(&state, next + HZ / 50);
        position += (segment == 1 ? -(int32_t)count : (int32_t)count) * 4;
        mailbox.commanded[segment] = position;
        mailbox.position[segment] = (int16_t)REG(tim + 36);
    }
    REG(GPIOA + 16) = (STEP | DIR) << 16;
    REG(GPIOA) = 0x88444488u;
    REG(tim) = 0;
    mailbox.emitted = state.emitted;
    mailbox.observed = state.observed;
    mailbox.invalid = state.invalid;
    mailbox.missing = state.missing;
    mailbox.max_poll_cycles = state.max_gap;
}

void Agent_Reset_Handler(void) {
    __asm volatile("cpsid i" ::: "memory");
    run();
    __asm volatile("dmb" ::: "memory");
    mailbox.completion = 0x4d4f544eu;
    for (;;) __asm volatile("nop");
}