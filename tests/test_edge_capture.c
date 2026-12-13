#include "scheduler/edge_capture.h"
#include "protocol/dispatch.h"
#include "resource/pio_dma.h"
#include "hardware/clocks.h"

#include <assert.h>
#include <string.h>

static sim_pio_registers registers;
static uint32_t fifo[4][8], head[4], tail[4], configured[4], enabled_mask;
static uint64_t now;
static bool inputs_valid = true, claim_failure, init_failure;
static unsigned releases;
const pio_program_t probe_io_timestamp_edges_program = {NULL, 20, -1};

uint64_t time_us_64(void) { return now; }
uint32_t clock_get_hz(unsigned clock) { (void)clock; return 125000000; }
bool board_data_inputs_valid(uint32_t mask) { return inputs_valid && mask != 0; }
bool probe_pio_dma_claim(probe_resources *resources, probe_pio_dma *lease, uint8_t owner,
                        const pio_program_t *program, uint count, uint dma_count,
                        const probe_claim *extra, size_t extra_count) {
    assert(program == &probe_io_timestamp_edges_program && !dma_count && count == extra_count);
    if (claim_failure || !probe_claim_resources(resources, owner, extra, extra_count)) return false;
    *lease = (probe_pio_dma){.pio = &registers, .program = program, .owner = owner, .sm_count = count};
    for (uint index = 0; index < count; ++index) lease->sms[index] = index;
    return true;
}
void probe_pio_dma_release(probe_resources *resources, probe_pio_dma *lease) {
    probe_release_resources(resources, lease->owner);
    memset(lease, 0, sizeof *lease);
    ++releases;
}
int pio_sm_init(PIO pio, uint sm, uint pc, const pio_sm_config *config) {
    (void)pio; (void)pc;
    configured[sm] = config->jump_pin;
    return init_failure ? -1 : 0;
}
void pio_enable_sm_mask_in_sync(PIO pio, uint mask) { (void)pio; enabled_mask = mask; }
bool pio_sm_is_rx_fifo_empty(PIO pio, uint sm) { (void)pio; return head[sm] == tail[sm]; }
uint32_t pio_sm_get(PIO pio, uint sm) { (void)pio; return fifo[sm][head[sm]++]; }
static void push(uint sm, uint32_t word) { assert(tail[sm] < 8); fifo[sm][tail[sm]++] = word; }

int main(void) {
    probe_session session = {.mode = PROBE_OBSERVE, .deadline_us = 1000};
    uint8_t pins[] = {2, 5};
    uint32_t endpoint, level, timestamp;
    assert(probe_edge_capture_start(&session, pins, 2, 900) == 0);
    assert(configured[0] == 2 && configured[1] == 5 && enabled_mask == 3);
    assert(session.resources.observers[2] && session.resources.observers[5]);
    registers.fdebug = 0;
    push(0, 0); push(1, 1);
    assert(probe_edge_capture_next(&endpoint, &level, &timestamp) == EDGE_CAPTURE_INITIAL && endpoint == 1 && !level && !timestamp);
    assert(probe_edge_capture_next(&endpoint, &level, &timestamp) == EDGE_CAPTURE_INITIAL && endpoint == 2 && level == 1 && !timestamp);
    push(0, UINT32_MAX - 5); push(1, UINT32_MAX - 3);
    assert(probe_edge_capture_next(&endpoint, &level, &timestamp) == EDGE_CAPTURE_EDGE && endpoint == 1 && level == 1 && timestamp == 26);
    assert(probe_edge_capture_next(&endpoint, &level, &timestamp) == EDGE_CAPTURE_EDGE && endpoint == 2 && !level && timestamp == 18);
    assert(probe_edge_capture_next(&endpoint, &level, &timestamp) == EDGE_CAPTURE_EMPTY);
    registers.fdebug = 1u << 1;
    assert(probe_edge_capture_next(&endpoint, &level, &timestamp) == EDGE_CAPTURE_OVERFLOW);
    probe_edge_capture_stop();
    assert(!session.resources.observers[2] && !session.resources.observers[5] && releases == 1);
    registers.fdebug = 0;
    pins[1] = pins[0];
    assert(probe_edge_capture_start(&session, pins, 2, 900) == STATUS_INVALID);
    pins[1] = 5;
    inputs_valid = false;
    assert(probe_edge_capture_start(&session, pins, 2, 900) == STATUS_DENIED);
    inputs_valid = true;
    claim_failure = true;
    assert(probe_edge_capture_start(&session, pins, 2, 900) == STATUS_CONFLICT);
    claim_failure = false;
    init_failure = true;
    assert(probe_edge_capture_start(&session, pins, 2, 900) == STATUS_CONFLICT && releases == 2);
    init_failure = false;
    assert(probe_edge_capture_start(&session, pins, 2, 900) == 0);
    registers.fdebug = 0;
    now = 900;
    assert(probe_edge_capture_next(&endpoint, &level, &timestamp) == EDGE_CAPTURE_EXPIRED);
    probe_edge_capture_stop();
    assert(releases == 3);
    session.mode = PROBE_COOPERATIVE;
    session.deadline_us = 2000;
    assert(!probe_edge_stream_start(&session,pins,2));
    registers.fdebug = 0;
    uint64_t wide;
    push(0,0);
    push(0,UINT32_MAX - (1u << 30));
    assert(probe_edge_stream_next(&endpoint,&level,&wide) == EDGE_CAPTURE_INITIAL);
    now = (1ull << 32) + 1000;
    session.deadline_us = now + 1000;
    assert(probe_edge_stream_next(&endpoint,&level,&wide) == EDGE_CAPTURE_EDGE);
    assert(wide == (1ull << 32) + 6);
    now += 1000;
    assert(probe_edge_stream_next(&endpoint,&level,&wide) == EDGE_CAPTURE_EXPIRED);
    probe_edge_capture_stop();
    assert(releases == 4);
}