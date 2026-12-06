#include <stdint.h>

#define REG(address) (*(volatile uint32_t *)(uintptr_t)(address))
#define GPIOA UINT32_C(0x40010800)
#define CLOCK REG(0xe0001004)

enum { HZ = 8000000, LIMIT = 64, ALLOWED = 0x3ff, TIMER_TAG = 0x8000, FALL_TAG = 0x4000 };
enum { OK, INVALID, WAIT_TIMEOUT, NO_CLOCK, OVERFLOW };
enum { CAPTURE = 1, PLAYBACK = 2 };

static volatile struct {
    uint32_t completion, mode, pins, initial, rising, falling, window, count;
    uint32_t ready, go, status, clock_hz, max_poll, max_timer_read, overcaptures, observed;
    uint32_t ticks[LIMIT];
    uint16_t tags[LIMIT];
    uint32_t observed_cycles;
} mailbox __attribute__((section(".agent_result")));
_Static_assert(sizeof mailbox <= 512, "Logic mailbox exceeds the SRAM runner result window");

extern uint32_t _agent_stack_top;
void Agent_Reset_Handler(void);

__attribute__((section(".isr_vector"), used))
static const uintptr_t vectors[] = {(uintptr_t)&_agent_stack_top, (uintptr_t)Agent_Reset_Handler};

typedef struct { uint32_t address; unsigned first, count; } timer_map;
static const timer_map timers[] = {{0x40000000, 0, 4}, {0x40000400, 6, 2}, {0x40012c00, 8, 2}};

static void pin_mode(uint32_t pins, unsigned mode) {
    for (unsigned bank = 0; bank < 2; ++bank) {
        uint32_t address = GPIOA + 4 * bank, value = REG(address);
        for (unsigned pin = 0; pin < 8; ++pin) if (pins & (1u << (8 * bank + pin))) {
            value = (value & ~(15u << (4 * pin))) | (mode << (4 * pin));
        }
        REG(address) = value;
    }
}

static void write_pins(uint32_t pins, uint32_t levels) {
    REG(GPIOA + 16) = levels | ((pins & ~levels) << 16);
}

static unsigned configure_timers(uint32_t rising, uint32_t falling) {
    unsigned enabled = 0;
    REG(0x4002101c) |= 3u;
    REG(0x40021018) |= 1u << 11;
    for (unsigned index = 0; index < 3; ++index) {
        const timer_map *map = &timers[index];
        uint32_t tim = map->address, control = 0, selection = 0;
        for (unsigned channel = 0; channel < map->count; ++channel) {
            uint32_t pin = 1u << (map->first + channel);
            if (!((rising | falling) & pin)) continue;
            selection |= 1u << (8 * channel);
            control |= (falling & pin ? 3u : 1u) << (4 * channel);
        }
        if (index == 0 && (rising & falling & 1u)) {
            selection = (selection & ~0xff00u) | 0x0200u;
            control = (control & ~0xffu) | 0x31u;
        }
        if (!control) continue;
        enabled |= 1u << index;
        REG(tim) = 0;
        REG(tim + 4) = 0;
        REG(tim + 8) = 0;
        REG(tim + 12) = 0;
        REG(tim + 32) = 0;
        REG(tim + 24) = selection & 0xffffu;
        REG(tim + 28) = selection >> 16;
        REG(tim + 40) = 0;
        REG(tim + 44) = 0xffffu;
        REG(tim + 20) = 1;
        REG(tim + 16) = 0;
        REG(tim + 32) = control;
        REG(tim) = 1;
    }
    return enabled;
}

static void record(uint32_t tick, uint16_t tag) {
    unsigned index = mailbox.observed;
    if (index >= LIMIT) { mailbox.status = OVERFLOW; return; }
    mailbox.ticks[index] = tick;
    mailbox.tags[index] = tag;
    mailbox.observed = index + 1;
}

static void drain_timers(unsigned enabled, uint32_t dual, uint32_t origin) {
    for (unsigned index = 0; index < 3; ++index) {
        if (!(enabled & (1u << index))) continue;
        const timer_map *map = &timers[index];
        uint32_t tim = map->address, status = REG(tim + 16), control = REG(tim + 32);
        if (status & 0x1e00u) {
            ++mailbox.overcaptures;
            REG(tim + 16) = ~UINT32_C(0x1e00);
        }
        for (unsigned channel = 0; channel < map->count; ++channel) {
            uint32_t flag = 1u << (channel + 1);
            if (!(status & flag)) continue;
            uint32_t timestamp = REG(tim + 52 + 4 * channel), before = CLOCK;
            uint32_t counter = REG(tim + 36), after = CLOCK;
            if (after - before > mailbox.max_timer_read) mailbox.max_timer_read = after - before;
            unsigned pin = dual && index == 0 && channel == 1 ? 0 : map->first + channel;
            uint32_t falling = control & (2u << (4 * channel));
            record(before + (after - before) / 2 - (uint16_t)(counter - timestamp) - origin,
                   (uint16_t)(TIMER_TAG | (falling ? FALL_TAG : 0) | pin));
        }
    }
}

static void capture(uint32_t pins) {
    uint32_t rising = mailbox.rising, falling = mailbox.falling, initial = mailbox.initial;
    uint32_t dual = rising & falling;
    if (((rising | falling) & ~UINT32_C(0x3cf)) || ((rising | falling) & ~pins) ||
        (dual && (dual != 1u || ((rising | falling) & 2u)))) { mailbox.status = INVALID; return; }
    write_pins(pins, initial);
    pin_mode(pins, 8);
    const uint32_t lock = pins | 0x10000u;
    REG(GPIOA + 24) = lock;
    REG(GPIOA + 24) = pins;
    REG(GPIOA + 24) = lock;
    (void)REG(GPIOA + 24);
    if ((REG(GPIOA + 24) & lock) != lock) { mailbox.status = INVALID; return; }
    unsigned enabled = configure_timers(rising, falling);
    uint32_t deadline = CLOCK + HZ, previous = REG(GPIOA + 8) & pins;
    mailbox.initial = previous;
    mailbox.ready = 1;
    while ((REG(GPIOA + 8) & pins) == previous) {
        if ((int32_t)(CLOCK - deadline) >= 0) { mailbox.status = WAIT_TIMEOUT; goto stop; }
    }
    uint32_t origin = CLOCK, last = origin;
    do {
        uint32_t levels = REG(GPIOA + 8) & pins, now = CLOCK;
        if (now - last > mailbox.max_poll) mailbox.max_poll = now - last;
        last = now;
        if (levels != previous) { record(now - origin, (uint16_t)levels); previous = levels; }
        drain_timers(enabled, dual, origin);
    } while (last - origin < mailbox.window && mailbox.status == OK);
    mailbox.observed_cycles = last - origin;
stop:
    for (unsigned index = 0; index < 3; ++index)
        if (enabled & (1u << index)) REG(timers[index].address) = 0;
}

static void playback(uint32_t pins) {
    uint32_t count = mailbox.count, last = 0;
    if (!count || count > LIMIT) { mailbox.status = INVALID; return; }
    for (unsigned index = 0; index < count; ++index) {
        uint32_t tick = mailbox.ticks[index];
        if (tick <= last || tick > mailbox.window || (mailbox.tags[index] & ~pins)) { mailbox.status = INVALID; return; }
        last = tick;
    }
    write_pins(pins, mailbox.initial);
    pin_mode(pins, 2);
    uint32_t deadline = CLOCK + HZ;
    mailbox.ready = 1;
    while (!mailbox.go) {
        if ((int32_t)(CLOCK - deadline) >= 0) { mailbox.status = WAIT_TIMEOUT; goto release; }
    }
    uint32_t origin = CLOCK;
    for (unsigned index = 0; index < count; ++index) {
        while (CLOCK - origin < mailbox.ticks[index]) {}
        write_pins(pins, mailbox.tags[index]);
        mailbox.ticks[index] = CLOCK - origin;
    }
    mailbox.observed = count;
    mailbox.observed_cycles = mailbox.ticks[count - 1];
    deadline = CLOCK + HZ / 5;
    while (mailbox.go != 2 && (int32_t)(CLOCK - deadline) < 0) {}
    if (mailbox.go != 2) mailbox.status = WAIT_TIMEOUT;
release:
    pin_mode(pins, 8);
    write_pins(pins, mailbox.initial);
}

static void run(void) {
    uint32_t pins = mailbox.pins;
    if (!pins || (pins & ~ALLOWED) || (mailbox.initial & ~pins) || !mailbox.window || mailbox.window > HZ / 4) {
        mailbox.status = INVALID; return;
    }
    REG(0xe000edfc) |= 1u << 24;
    REG(0xe0001000) |= 1u;
    CLOCK = 0;
    __asm volatile("nop; nop; nop");
    if (!CLOCK) { mailbox.status = NO_CLOCK; return; }
    mailbox.clock_hz = HZ;
    REG(0x40021018) |= 1u << 2;
    if (mailbox.mode == CAPTURE) capture(pins);
    else if (mailbox.mode == PLAYBACK) playback(pins);
    else mailbox.status = INVALID;
}

void Agent_Reset_Handler(void) {
    __asm volatile("cpsid i" ::: "memory");
    run();
    __asm volatile("dmb" ::: "memory");
    mailbox.completion = 0x4d4f544eu;
    for (;;) __asm volatile("nop");
}