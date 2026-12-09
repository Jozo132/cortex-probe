#include "jtag/sequence.h"

#include <assert.h>

typedef struct {
    unsigned clocks, stop;
    uint64_t tms, tdi;
} vector;

static bool tick(void *context, bool tms, bool tdi, bool *tdo) {
    vector *state = context;
    if (state->clocks == state->stop) return false;
    unsigned bit = state->clocks++;
    state->tms |= (uint64_t)tms << bit;
    state->tdi |= (uint64_t)tdi << bit;
    if (tdo) *tdo = !tdi;
    return true;
}

static bool batch(void *context, bool tms, uint32_t tdi, unsigned count, uint32_t *tdo) {
    uint32_t result = 0;
    for (unsigned bit = 0; bit < count; ++bit) {
        bool value = false;
        if (!tick(context, tms, ((tdi >> bit) & 1u) != 0, tdo ? &value : NULL)) return false;
        result |= (uint32_t)value << bit;
    }
    if (tdo) *tdo = result;
    return true;
}

int main(void) {
    const uint8_t scan[] = {2, 0x89, 0xa6, 0xff, 0xc1, 0xfe};
    vector state = {.stop = 64};
    uint8_t out[8];
    size_t size = sizeof(out);
    assert(probe_jtag_sequences(scan, sizeof(scan), false, out, &size, tick, &state) == PROBE_JTAG_OK);
    assert(state.clocks == 10 && state.tms == 0x200 && state.tdi == 0x1a6);
    assert(size == 3 && out[0] == 0x59 && out[1] == 0 && out[2] == 1);
    state = (vector){.stop = 64};
    size = sizeof(out);
    assert(probe_jtag_sequences_batched(scan, sizeof(scan), false, out, &size, NULL, batch, &state) == PROBE_JTAG_OK);
    assert(state.clocks == 10 && state.tms == 0x200 && state.tdi == 0x1a6);
    assert(size == 3 && out[0] == 0x59 && out[1] == 0 && out[2] == 1);

    state = (vector){.stop = 64};
    size = sizeof(out);
    assert(probe_jtag_sequences(scan, sizeof(scan) - 1, false, out, &size, tick, &state) == PROBE_JTAG_INVALID);
    assert(state.clocks == 0 && size == 0);
    size = 2;
    assert(probe_jtag_sequences(scan, sizeof(scan), false, out, &size, tick, &state) == PROBE_JTAG_INVALID);
    assert(state.clocks == 0 && size == 0);
    state.stop = 3;
    size = sizeof(out);
    assert(probe_jtag_sequences(scan, sizeof(scan), false, out, &size, tick, &state) == PROBE_JTAG_INTERRUPTED);
    assert(state.clocks == 3 && size == 0);

    const uint8_t full[] = {1, 0x80, 0, 0, 0, 0, 0, 0, 0, 0};
    state = (vector){.stop = 64};
    size = sizeof(out);
    assert(probe_jtag_sequences(full, sizeof(full), false, out, &size, tick, &state) == PROBE_JTAG_OK);
    assert(state.clocks == 64 && size == 8 && out[0] == 0xff && out[7] == 0xff);
    state = (vector){.stop = 64};
    size = sizeof(out);
    assert(probe_jtag_sequences_batched(full, sizeof(full), false, out, &size, NULL, batch, &state) == PROBE_JTAG_OK);
    assert(state.clocks == 64 && size == 8 && out[0] == 0xff && out[7] == 0xff);
}