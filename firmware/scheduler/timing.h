#ifndef PROBE_SCHEDULER_TIMING_H
#define PROBE_SCHEDULER_TIMING_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

enum { PROBE_TIMING_LIMIT = 16, PROBE_TIMING_MAX_US = 1000000, PROBE_TIMING_LEAD_US = 1000 };

typedef struct {
    uint64_t scheduled, serviced;
} probe_timing_sample;

typedef struct {
    probe_timing_sample samples[PROBE_TIMING_LIMIT];
    size_t count, completed;
} probe_timing;

bool probe_timing_start(probe_timing *timing, const uint32_t *offsets, size_t count, uint64_t now);
void probe_timing_service(probe_timing *timing, uint64_t now);
void probe_timing_cancel(probe_timing *timing);

#endif