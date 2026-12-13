#ifndef CORTEX_MODULE_H
#define CORTEX_MODULE_H
#include <stdint.h>
#include <stdbool.h>

enum { MODULE_INIT, MODULE_START, MODULE_STEP, MODULE_STOP, MODULE_RESET, MODULE_DESTROY };
enum { MODULE_OK, MODULE_DONE, MODULE_ERROR };
enum { MODULE_GPIO = 1, MODULE_EVENTS = 2, MODULE_TUNNEL = 4, MODULE_EDGES = 8,
    MODULE_HAS_UART = 16, MODULE_HAS_PWM = 32, MODULE_HAS_SPI = 64, MODULE_STREAM = 128,
    MODULE_LOGICAL_GPIO = 256, MODULE_LOGICAL_PORT_LIMIT = 8 };
enum { MODULE_STREAM_WORDS = 4096, MODULE_STREAM_BATCH = 512 };
// Atomic two-pin value and hold time, 1..178956971 microseconds.
static inline uint32_t module_pair(uint32_t levels, uint32_t us) {
    return ((us - 1u) * 24u) | (levels & 3u);
}
enum { MODULE_UART = 1, MODULE_PWM, MODULE_SPI, MODULE_SPI_PERIPHERAL };
enum { MODULE_FRAMING = 1, MODULE_PARITY = 2, MODULE_BREAK = 4, MODULE_RX_OVERRUN = 8 };

typedef struct {
    uint64_t last_rx_us;
    uint32_t kind, rate, errors, writable, rx_count, tx_count, duty;
    uint16_t rx[32], tx[32];
} module_device;
typedef struct {
    uint32_t abi, size, features;
    bool (*emit)(uint32_t type, uint32_t value);
    int (*read)(void);
    bool (*write)(uint8_t byte);
    int (*peek)(void);
    uint32_t (*available)(void);
    uint32_t (*writable)(void);
    // MODULE_STREAM only. Reserve writable DMA memory, fill it, then
    // submit once. Pending counts words yet to reach the output pins.
    uint32_t *(*reserve)(void);
    bool (*submit)(uint32_t count);
    uint32_t (*pending)(void);
    void (*cancel)(uint32_t idle_pair);
    // Refresh the DMA snapshot during a callback. Replaces edges and
    // edge_count. False indicates a lost observation.
    bool (*drain)(void);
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
    module_device *devices;
    uint32_t device_count;
    uint64_t stream_us;
    const uint32_t *edge_ticks; // 4 MHz, modulo 2^32, parallel to edges
    uint32_t port_count, input_ports, output_ports;
} module_context;

typedef uint32_t module_port_id;

static inline bool module_gpio_read(const module_context *context, module_port_id port, bool *level) {
    if (!context || !level || !context->services || context->size < sizeof(*context) ||
        context->services->abi < 4 || !(context->services->features & MODULE_LOGICAL_GPIO) ||
        port >= MODULE_LOGICAL_PORT_LIMIT || port >= context->port_count ||
        !(context->input_ports & (UINT32_C(1) << port))) return false;
    *level = (context->inputs & (UINT32_C(1) << port)) != 0;
    return true;
}

static inline bool module_gpio_write(module_context *context, module_port_id port, bool level) {
    if (!context || !context->services || context->size < sizeof(*context) ||
        context->services->abi < 4 || !(context->services->features & MODULE_LOGICAL_GPIO) ||
        port >= MODULE_LOGICAL_PORT_LIMIT || port >= context->port_count ||
        !(context->output_ports & (UINT32_C(1) << port))) return false;
    uint32_t mask = UINT32_C(1) << port;
    if (level) context->outputs |= mask;
    else context->outputs &= ~mask;
    return true;
}

#ifdef __cplusplus
extern "C"
#endif
uint32_t module_main(module_context *, uint32_t phase);
#endif
