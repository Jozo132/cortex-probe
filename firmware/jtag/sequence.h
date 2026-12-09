#ifndef PROBE_JTAG_SEQUENCE_H
#define PROBE_JTAG_SEQUENCE_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

typedef bool (*probe_jtag_cycle)(void *context, bool tms, bool tdi, bool *tdo);
typedef bool (*probe_jtag_bits)(void *context, bool tms, uint32_t tdi, unsigned count, uint32_t *tdo);

typedef enum {
    PROBE_JTAG_OK, PROBE_JTAG_INVALID, PROBE_JTAG_INTERRUPTED
} probe_jtag_result;

probe_jtag_result probe_jtag_sequences(const uint8_t *input, size_t input_size, bool padded,
                                      uint8_t *output, size_t *output_size,
                                      probe_jtag_cycle cycle, void *context);
probe_jtag_result probe_jtag_sequences_batched(const uint8_t *input, size_t input_size, bool padded,
                                              uint8_t *output, size_t *output_size,
                                              probe_jtag_cycle cycle, probe_jtag_bits bits, void *context);

#endif