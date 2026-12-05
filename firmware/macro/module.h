#ifndef PROBE_MACRO_MODULE_H
#define PROBE_MACRO_MODULE_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

enum { MACRO_ABI = 1, MACRO_IMAGE_LIMIT = 4096, MACRO_HEADER_SIZE = 64, MACRO_PASSIVE_DIGITAL = 1 };
enum { MACRO_BEGIN, MACRO_SAMPLE, MACRO_END, MACRO_MESSAGE };
enum { MACRO_CONTINUE, MACRO_FINISH, MACRO_FAIL };

typedef struct {
    uint32_t kind, endpoint, sample_index, value, parameter;
} macro_event;

typedef struct {
    uint32_t result;
    uint32_t state[15];
} macro_context;

typedef uint32_t (*macro_entry)(macro_context *, const macro_event *);

bool probe_macro_validate(const uint8_t *package, size_t size, uint32_t load_address);

#endif