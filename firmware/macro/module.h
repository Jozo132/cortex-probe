#ifndef PROBE_MACRO_MODULE_H
#define PROBE_MACRO_MODULE_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

enum { MACRO_ABI = 1, MACRO_TIMED_ABI = 2, MACRO_IMAGE_LIMIT = 4096, MACRO_HEADER_SIZE = 64,
       MACRO_TIMED_HEADER_SIZE = 80, MACRO_PASSIVE_DIGITAL = 1, MACRO_TIMED_DIGITAL = 3 };
enum { MACRO_BEGIN, MACRO_SAMPLE, MACRO_END, MACRO_MESSAGE, MACRO_EDGE, MACRO_OUTPUT, MACRO_OUTPUT_DONE };
enum { MACRO_CONTINUE, MACRO_FINISH, MACRO_FAIL, MACRO_PULSE };
enum { MACRO_SIGNED_STEP = 7, MACRO_GENERATE_STEP = 4 };
enum { MACRO_PULSE_QUEUED, MACRO_PULSE_INVALID, MACRO_PULSE_LATE, MACRO_PULSE_BUSY, MACRO_PULSE_DENIED };

typedef struct {
    uint32_t kind, endpoint, sample_index, value, parameter;
    uint32_t timestamp_us;
} macro_event;

typedef struct {
    uint32_t result;
    uint32_t state[15];
    uint32_t pulse_at_us, pulse_width_us, pulse_level;
} macro_context;

typedef uint32_t (*macro_entry)(macro_context *, const macro_event *);

bool probe_macro_validate(const uint8_t *package, size_t size, uint32_t load_address);

#endif