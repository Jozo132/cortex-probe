#ifndef PROBE_MACRO_MODULE_H
#define PROBE_MACRO_MODULE_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

enum { MACRO_ABI = 1, MACRO_TIMED_ABI = 2, MACRO_IMAGE_LIMIT = 4096, MACRO_HEADER_SIZE = 64,
       MACRO_TIMED_HEADER_SIZE = 80, MACRO_PASSIVE_DIGITAL = 1, MACRO_TIMED_DIGITAL = 3 };
enum { MACRO_V3_ABI = 3, MACRO_V3_IMAGE_LIMIT = 65536, MACRO_V3_DATA_LIMIT = 16384,
    MACRO_V3_DATA_OFFSET = MACRO_V3_IMAGE_LIMIT + MACRO_V3_DATA_LIMIT,
    MACRO_V3_ENDPOINT_LIMIT = 8, MODULE_ENDPOINT_LIMIT = 16, MACRO_V3_FIELD_LIMIT = 8, MACRO_V3_FIXED_HEADER = 64,
    MACRO_V3_ENDPOINT_BYTES = 20, MACRO_V3_FIELD_BYTES = 28,
    MACRO_V3_HEADER_LIMIT = MACRO_V3_FIXED_HEADER + MACRO_V3_ENDPOINT_LIMIT * MACRO_V3_ENDPOINT_BYTES +
                   2 * MACRO_V3_FIELD_LIMIT * MACRO_V3_FIELD_BYTES,
    MODULE_HEADER_LIMIT = MACRO_V3_HEADER_LIMIT +
        (MODULE_ENDPOINT_LIMIT - MACRO_V3_ENDPOINT_LIMIT) * MACRO_V3_ENDPOINT_BYTES + 64,
    MACRO_V3_CAPTURE = 1, MACRO_V3_EDGES = 2, MACRO_V3_TIMED = 4, MACRO_V3_HIL = 8, MACRO_V3_EDGE_LIMIT = 4,
    MACRO_V3_U32 = 1, MACRO_V3_I32 = 2 };
enum { MACRO_BEGIN, MACRO_SAMPLE, MACRO_END, MACRO_MESSAGE, MACRO_EDGE, MACRO_OUTPUT, MACRO_OUTPUT_DONE, MACRO_HIL_UPDATE };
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

typedef struct macro_v3_context macro_v3_context;
typedef struct {
    uint32_t version, size, capabilities;
    bool (*parameter)(macro_v3_context *, uint32_t, uint32_t *);
    bool (*result)(macro_v3_context *, uint32_t, uint32_t);
    bool (*level)(macro_v3_context *, uint32_t, bool *);
    uint32_t (*pulse)(macro_v3_context *, uint32_t, uint32_t, uint32_t, uint32_t);
    bool (*output)(macro_v3_context *, uint32_t, bool);
} macro_v3_services;

struct macro_v3_context {
    const macro_v3_services *services;
    void *data;
    uint32_t data_size;
};

typedef uint32_t (*macro_v3_entry)(macro_v3_context *, const macro_event *);

bool probe_macro_validate(const uint8_t *package, size_t size, uint32_t load_address);

#endif