#include "macro/runtime.h"
#include "scheduler/timed_io.h"
#include "analyzer/capture.h"
#include "scheduler/edge_capture.h"
#if PROBE_BENCH_PERSISTENCE
#include "bench/store.h"
#endif
#include <string.h>

static probe_gpio_lease lease;
static uint64_t now, expires, cutoff;
static uint32_t edge, requested, width, arms;
static uint8_t cutoff_observation;
static bool queued, pending_edge, revoked, open_drain;
static uint16_t capture_mask, capture_count;
static bool capture_active;
static probe_session *edge_session;
static uint8_t edge_position;
static bool edge_overflow;
uint16_t probe_edge_capture_start(probe_session *session, const uint8_t *pins, uint8_t count, uint64_t deadline) {
    if (!session || session->mode != PROBE_OBSERVE || !pins || count != 2 || deadline <= now || edge_session) return STATUS_INVALID;
    probe_claim claims[2] = {{RES_GPIO, pins[0], false}, {RES_GPIO, pins[1], false}};
    if (!probe_claim_resources(&session->resources, 14, claims, 2)) return STATUS_CONFLICT;
    edge_session = session;
    edge_position = 0;
    edge_overflow = false;
    return 0;
}
uint8_t probe_edge_capture_next(uint32_t *endpoint, uint32_t *level, uint32_t *timestamp) {
    if (!edge_session) return EDGE_CAPTURE_EXPIRED;
    if (edge_overflow) return EDGE_CAPTURE_OVERFLOW;
    if (edge_position >= 6) return EDGE_CAPTURE_EMPTY;
    static const uint32_t levels[] = {0, 1, 1, 0, 0, 1};
    static const uint32_t stamps[] = {0, 0, 26, 18, 42, 34};
    *endpoint = (edge_position % 2) + 1;
    *level = levels[edge_position];
    *timestamp = stamps[edge_position];
    return edge_position++ < 2 ? EDGE_CAPTURE_INITIAL : EDGE_CAPTURE_EDGE;
}
void probe_edge_capture_stop(void) {
    if (edge_session) probe_release_resources(&edge_session->resources, 14);
    edge_session = NULL;
}

void *memcpy(void *destination, const void *source, size_t count) {
    uint8_t *out = destination;
    const uint8_t *in = source;
    for (size_t index = 0; index < count; ++index) out[index] = in[index];
    return destination;
}

void *memset(void *destination, int value, size_t count) {
    uint8_t *out = destination;
    for (size_t index = 0; index < count; ++index) out[index] = value;
    return destination;
}

int memcmp(const void *left, const void *right, size_t count) {
    const uint8_t *lhs = left, *rhs = right;
    for (size_t index = 0; index < count; ++index) if (lhs[index] != rhs[index]) return lhs[index] - rhs[index];
    return 0;
}

#if PROBE_BENCH_PERSISTENCE
size_t strlen(const char *text) {
    size_t length = 0;
    while (text[length]) ++length;
    return length;
}

int strcmp(const char *left, const char *right) {
    while (*left && *left == *right) { ++left; ++right; }
    return (unsigned char)*left - (unsigned char)*right;
}

void *memmove(void *destination, const void *source, size_t count) {
    uint8_t *out = destination;
    const uint8_t *in = source;
    if (out < in) for (size_t index = 0; index < count; ++index) out[index] = in[index];
    else while (count) { --count; out[count] = in[count]; }
    return destination;
}

static uint8_t bench_flash[32768];
static bool bench_read(void *context, uint32_t offset, void *data, size_t bytes) {
    (void)context;
    if (offset > sizeof bench_flash || bytes > sizeof bench_flash - offset) return false;
    memcpy(data, bench_flash + offset, bytes);
    return true;
}
static bool bench_erase(void *context, uint32_t offset, size_t bytes) {
    (void)context;
    if (offset % 16384 || bytes != 16384 || offset > sizeof bench_flash - bytes) return false;
    memset(bench_flash + offset, 0xff, bytes);
    return true;
}
static bool bench_program(void *context, uint32_t offset, const void *data, size_t bytes) {
    (void)context;
    if (offset % BENCH_STORE_PAGE || bytes != BENCH_STORE_PAGE || offset > sizeof bench_flash - bytes) return false;
    const uint8_t *input = data;
    for (size_t index = 0; index < bytes; ++index) {
        if ((bench_flash[offset + index] & input[index]) != input[index]) return false;
        bench_flash[offset + index] &= input[index];
    }
    return true;
}
const bench_store *probe_bench_board_store(void) {
    static const bench_store store = {NULL, bench_read, bench_erase, bench_program,
                                      {0, 16384}, 16384, 8192, 4096, true};
    static bool initialized;
    if (!initialized) { memset(bench_flash, 0xff, sizeof bench_flash); initialized = true; }
    return &store;
}
bench_result probe_bench_board_provision(const uint8_t evidence[32]) { (void)evidence; return BENCH_DENIED; }
#endif

static bool accept(void *context, uint32_t mask) { (void)context; return mask != 0; }
static uint32_t read_gpio(void *context) { (void)context; return 0; }
static const probe_gpio_io gpio = {.prepare = accept, .release = accept, .read = read_gpio};

uint16_t probe_timed_io_start(probe_session *session, const probe_gpio_io *receiver, uint8_t input, uint8_t output,
                              uint64_t deadline) {
    open_drain = (output & TIMED_IO_OPEN_DRAIN) != 0;
    output &= ~TIMED_IO_OPEN_DRAIN;
    if (input >= 16 || output >= 16 || input == output) return STATUS_INVALID;
    if (!probe_gpio_acquire_mixed(&lease, session, receiver, 1u << input, 1u << output, now)) return STATUS_CONFLICT;
    expires = deadline;
    queued = pending_edge = revoked = false;
    return 0;
}

uint8_t probe_timed_io_next(uint32_t *timestamp, uint32_t *level) {
    if (revoked || now >= expires) return TIMED_IO_EXPIRED;
    if (queued && now >= requested + width) { queued = false; return TIMED_IO_PULSE_DONE; }
    if (!pending_edge) return TIMED_IO_EMPTY;
    pending_edge = false;
    *timestamp = edge;
    *level = 1;
    return TIMED_IO_EDGE;
}

uint8_t probe_timed_io_pulse(uint32_t at, uint32_t duration, uint32_t level) {
    if (revoked || !lease.session) return TIMED_PULSE_DENIED;
    if (at < now + 32) return TIMED_PULSE_LATE;
    if (queued) return TIMED_PULSE_BUSY;
    if (level > 1 || (open_drain && level)) return TIMED_PULSE_INVALID;
    requested = at;
    width = duration;
    queued = true;
    ++arms;
    return TIMED_PULSE_OK;
}

bool probe_timed_io_pending(void) { return queued; }
bool probe_timed_io_callback_begin(void) {
    cutoff = now + TIMED_IO_CALLBACK_BUDGET_US;
    if (cutoff > expires) cutoff = expires;
    return lease.session && !revoked && now < cutoff;
}
bool probe_timed_io_callback_end(void) { return lease.session && !revoked && now < expires; }

__attribute__((used, noinline)) static void advance_callback_time(const uint32_t *frame) {
    const uint8_t *resume = (const uint8_t *)(uintptr_t)frame[6];
    if (resume[-2] == 1) { now += 80; return; }
    cutoff_observation = 1 + (queued ? 1 : 0) + (queued && now >= requested && now < requested + width ? 1 : 0);
    now = cutoff;
    revoked = true;
    queued = false;
}

__attribute__((naked)) static void simulate_callback_interrupt(void) {
    __asm volatile("mrs r0, msp\n b advance_callback_time");
}

void probe_timed_io_stop(void) {
    queued = pending_edge = false;
    if (lease.session) probe_gpio_release(&lease);
}

uint16_t probe_capture_command(probe_resources *resources, const probe_packet *request, uint8_t *output,
                               size_t capacity, uint32_t *size) {
    if (request->command == CMD_CAPTURE_START) {
        if (request->size != 10 || capture_active) return STATUS_CONFLICT;
        const probe_claim claim = {RES_BUFFER, 0, true};
        if (!probe_claim_resources(resources, 13, &claim, 1)) return STATUS_CONFLICT;
        capture_mask = probe_get16(request->payload + 6);
        capture_count = probe_get16(request->payload + 4);
        capture_active = true;
        return 0;
    }
    if (!capture_active) return STATUS_CONFLICT;
    if (request->command == CMD_CAPTURE_STATUS && capacity >= 19) {
        memset(output, 0, 19);
        output[0] = 2;
        *size = 19;
        return 0;
    }
    if (request->command == CMD_CAPTURE_READ && request->size == 4) {
        uint16_t first = probe_get16(request->payload), count = probe_get16(request->payload + 2);
        if (first + count > capture_count || capacity < 2u * count) return STATUS_INVALID;
        for (uint16_t index = 0; index < count; ++index)
            probe_put16(output + 2 * index, ((first + index) % 4 == 1 || (first + index) % 4 == 2) ? capture_mask : 0);
        *size = 2u * count;
        return 0;
    }
    return STATUS_INVALID;
}

void probe_capture_cancel_finite(probe_resources *resources) {
    if (capture_active) probe_release_resources(resources, 13);
    capture_active = false;
}

static uint16_t swd_command(probe_session *session, const probe_packet *packet, uint8_t *reply,
                            uint32_t *size, uint64_t timestamp) {
    (void)session; (void)packet; (void)reply; (void)size; (void)timestamp;
    return 0;
}

static probe_state state = {.gpio_io = &gpio, .swd_command = swd_command, .quiesce = probe_macro_cancel,
                            .macro_command = probe_macro_command, .macro_active = probe_macro_active};

static volatile struct {
    uint32_t request_size, response_size;
    uint8_t bytes[PROBE_MAX_FRAME];
} mailbox __attribute__((section(".mailbox"), used));

extern uint8_t data_start[], data_end[], data_load[], bss_start[], bss_end[];
extern const uintptr_t vector[];

void reset(void) {
    static probe_rx rx;
    static probe_reply reply;
    static uint8_t frame[PROBE_MAX_FRAME];
    memcpy(data_start, data_load, (uintptr_t)data_end - (uintptr_t)data_start);
    memset(bss_start, 0, (uintptr_t)bss_end - (uintptr_t)bss_start);
    *(volatile uint32_t *)0xe000ed08u = (uintptr_t)vector;
    __asm volatile("dsb\n isb" ::: "memory");
    for (;;) {
        probe_packet packet;
        size_t count = mailbox.request_size;
        if (!count) continue;
        bool received = false;
        if (count <= sizeof mailbox.bytes) {
            for (size_t index = 0; index < count; ++index)
                if (probe_receive(&rx, mailbox.bytes[index], &packet) == PROBE_RX_PACKET) received = true;
        }
        mailbox.request_size = 0;
        if (!received) continue;
        if (packet.command == 0x06ff && packet.size == 9) {
            now = probe_get32(packet.payload);
            edge = probe_get32(packet.payload + 4);
            pending_edge = packet.payload[8] & 1;
            if (packet.payload[8] & 2) {
                const probe_claim conflict = {RES_GPIO, 2, true};
                probe_claim_resources(&state.session.resources, 1, &conflict, 1);
            }
            if (packet.payload[8] & 4) probe_release_resources(&state.session.resources, 1);
            if (packet.payload[8] & 8) probe_release_state(&state);
            if (packet.payload[8] & 16) edge_overflow = true;
            probe_expire_state(&state, now);
            probe_macro_service(&state.session.resources, now);
            probe_macro_service(&state.session.resources, now);
            reply.packet = (probe_packet){PROBE_VERSION, PROBE_RESPONSE, packet.command, packet.id, 14, reply.data};
            probe_put32(reply.data, queued ? requested : 0);
            probe_put32(reply.data + 4, state.session.resources.observers[1]);
            reply.data[8] = queued && now >= requested && now < requested + width;
            reply.data[9] = cutoff_observation;
            probe_put32(reply.data + 10, arms);
            cutoff_observation = 0;
        } else if (packet.command == 0x06fe && packet.size == 1) {
            int command = 0;
            bool ok = probe_macro_motion_invoke(probe_macro_motion_identity(), packet.payload[0] ? 1 : -1, 7, &command);
            reply.packet = (probe_packet){PROBE_VERSION, PROBE_RESPONSE, packet.command, packet.id, 5, reply.data};
            reply.data[0] = ok;
            probe_put32(reply.data + 1, (uint32_t)command);
        } else {
            probe_dispatch(&state, &packet, &reply, now);
        }
        size_t length = probe_encode(&reply.packet, frame);
        for (size_t index = 0; index < length; ++index) mailbox.bytes[index] = frame[index];
        mailbox.response_size = length;
    }
}

const uintptr_t vector[] __attribute__((section(".vectors"), used)) = {
    [0] = 0x2003fff8, [1] = (uintptr_t)reset, [11] = (uintptr_t)simulate_callback_interrupt
};