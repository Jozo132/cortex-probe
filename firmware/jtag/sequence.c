#include "sequence.h"

static unsigned cycles_for(uint8_t descriptor) {
    unsigned cycles = descriptor & 63u;
    return cycles ? cycles : 64u;
}

probe_jtag_result probe_jtag_sequences(const uint8_t *input, size_t input_size, bool padded,
                                      uint8_t *output, size_t *output_size,
                                      probe_jtag_cycle cycle, void *context) {
    if (!input || !input_size || !input[0] || !output_size || !cycle) return PROBE_JTAG_INVALID;
    const size_t capacity = *output_size;
    *output_size = 0;
    size_t cursor = 1, needed = 0;
    for (unsigned index = 0; index < input[0]; ++index) {
        if (cursor >= input_size) return PROBE_JTAG_INVALID;
        uint8_t descriptor = input[cursor++];
        unsigned bytes = (cycles_for(descriptor) + 7u) / 8u;
        if (bytes > input_size - cursor) return PROBE_JTAG_INVALID;
        if (descriptor & 128u) needed += bytes;
        cursor += bytes;
    }
    if ((!padded && cursor != input_size) || needed > capacity || (needed && !output)) return PROBE_JTAG_INVALID;

    cursor = 1;
    size_t written = 0;
    for (unsigned index = 0; index < input[0]; ++index) {
        uint8_t descriptor = input[cursor++];
        unsigned clocks = cycles_for(descriptor);
        bool tms = (descriptor & 64u) != 0, capture = (descriptor & 128u) != 0;
        for (unsigned bit = 0; bit < clocks; ++bit) {
            unsigned byte = bit / 8u, shift = bit % 8u;
            bool tdi = ((input[cursor + byte] >> shift) & 1u) != 0, tdo = false;
            if (!cycle(context, tms, tdi, capture ? &tdo : NULL)) return PROBE_JTAG_INTERRUPTED;
            if (capture) {
                if (!shift) output[written + byte] = 0;
                if (tdo) output[written + byte] |= (uint8_t)(1u << shift);
            }
        }
        unsigned bytes = (clocks + 7u) / 8u;
        cursor += bytes;
        if (capture) written += bytes;
    }
    *output_size = written;
    return PROBE_JTAG_OK;
}