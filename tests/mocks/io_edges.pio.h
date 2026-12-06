#ifndef TEST_IO_EDGES_PIO_H
#define TEST_IO_EDGES_PIO_H
#include "hardware/pio.h"
extern const pio_program_t probe_io_timestamp_edges_program;
static inline pio_sm_config probe_io_timestamp_edges_program_get_default_config(uint offset) {
    (void)offset;
    return pio_get_default_sm_config();
}
#endif