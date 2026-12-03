#include "timing.h"

bool probe_timing_start(probe_timing *timing, const uint32_t *offsets, size_t count, uint64_t now) {
    if (!offsets || !count || count > PROBE_TIMING_LIMIT || timing->completed < timing->count ||
        now > UINT64_MAX - PROBE_TIMING_LEAD_US - PROBE_TIMING_MAX_US) {
        return false;
    }
    for (size_t index = 0; index < count; ++index) {
        if (offsets[index] > PROBE_TIMING_MAX_US || (index && offsets[index] <= offsets[index - 1])) {
            return false;
        }
    }
    for (size_t index = 0; index < count; ++index) {
        timing->samples[index] = (probe_timing_sample){now + PROBE_TIMING_LEAD_US + offsets[index], 0};
    }
    timing->completed = 0;
    timing->count = count;
    return true;
}

void probe_timing_service(probe_timing *timing, uint64_t now) {
    while (timing->completed < timing->count && timing->samples[timing->completed].scheduled <= now) {
        timing->samples[timing->completed++].serviced = now;
    }
}

void probe_timing_cancel(probe_timing *timing) {
    timing->count = 0;
    timing->completed = 0;
}