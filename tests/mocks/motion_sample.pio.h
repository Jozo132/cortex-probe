#ifndef TEST_MOTION_SAMPLE_PIO_H
#define TEST_MOTION_SAMPLE_PIO_H
#include "hardware/pio.h"
static const uint16_t instructions[] = {0x4010};
static const pio_program_t probe_motion_sample_pins_program = {instructions, 1, -1};
static inline pio_sm_config probe_motion_sample_pins_program_get_default_config(uint offset) {
    return (pio_sm_config){.wrap_bottom = offset, .wrap_top = offset};
}
#endif