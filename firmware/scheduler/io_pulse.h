#ifndef PROBE_SCHEDULER_IO_PULSE_H
#define PROBE_SCHEDULER_IO_PULSE_H

#include "board/gpio_lease.h"

enum { PROBE_IO_PULSE_MAX_US = 8000 };

typedef struct {
    uint64_t at;
    uint8_t input;
} probe_io_edge;

typedef struct {
    uint32_t delay_us, width_us, mask, levels;
} probe_io_pulse_request;

typedef struct {
    uint64_t assert_at, release_at;
    uint32_t mask, levels;
} probe_io_pulse_window;

typedef enum {
    PROBE_IO_PULSE_PLANNED, PROBE_IO_PULSE_INVALID, PROBE_IO_PULSE_DENIED,
    PROBE_IO_PULSE_LATE, PROBE_IO_PULSE_EXPIRES
} probe_io_pulse_result;

probe_io_pulse_result probe_io_plan_pulse(const probe_gpio_lease *lease, const probe_io_edge *edge,
    const probe_io_pulse_request *request, uint64_t now, uint32_t minimum_lead_us,
    uint64_t run_expires_at, probe_io_pulse_window *window);

bool probe_io_encode_pio_pulse(const probe_io_pulse_window *window, uint64_t first_cycle_at, uint32_t fifo[3]);
bool probe_io_decode_pio_edge(uint64_t first_cycle_at, uint32_t counter, uint64_t *observed_at);

static inline bool probe_io_pulse_fits_deadline(uint64_t latest_epoch, uint64_t release,
    uint64_t run_deadline, uint64_t lease_deadline) {
    return latest_epoch <= run_deadline && run_deadline <= lease_deadline && release <= run_deadline - latest_epoch;
}

#endif