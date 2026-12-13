#ifndef CORTEX_MODULE_H
#define CORTEX_MODULE_H
#include <stdint.h>
#include <stdbool.h>

enum { MODULE_INIT, MODULE_START, MODULE_STEP, MODULE_STOP, MODULE_RESET, MODULE_DESTROY };
enum { MODULE_OK, MODULE_DONE, MODULE_ERROR };
enum { MODULE_GPIO = 1, MODULE_EVENTS = 2, MODULE_TUNNEL = 4, MODULE_EDGES = 8 };
typedef struct {
    uint32_t abi, size, features;
    bool (*emit)(uint32_t type, uint32_t value);
    int (*read)(void);
    bool (*write)(uint8_t byte);
    int (*peek)(void);
    uint32_t (*available)(void);
    uint32_t (*writable)(void);
} module_services;

typedef struct {
    uint64_t offset_us;
    uint32_t port, level;
} module_edge;

typedef struct {
    const module_services *services;
    uint32_t size, run_id;
    uint64_t tick, time_us, scheduled_us;
    uint32_t period_us, revision;
    const uint32_t *parameters;
    uint32_t *results;
    uint32_t inputs, outputs, changed;
    uint32_t message, has_message, connected;
    const module_edge *edges;
    uint32_t edge_count;
} module_context;

#ifdef __cplusplus
extern "C"
#endif
uint32_t module_main(module_context *, uint32_t phase);
#endif
