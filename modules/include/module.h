#ifndef CORTEX_MODULE_H
#define CORTEX_MODULE_H
#include <stdint.h>
#include <stddef.h>
#include <stdbool.h>

enum { MODULE_INIT, MODULE_START, MODULE_STEP, MODULE_STOP, MODULE_RESET, MODULE_DESTROY };
enum { MODULE_OK, MODULE_DONE, MODULE_ERROR };
enum { MODULE_GPIO = 1, MODULE_EVENTS = 2, MODULE_TUNNEL = 4, MODULE_EDGES = 8,
    MODULE_HAS_UART = 16, MODULE_HAS_PWM = 32, MODULE_HAS_SPI = 64, MODULE_STREAM = 128,
    MODULE_LOGICAL_GPIO = 256, MODULE_ROUTE_EVENTS = 512, MODULE_LOGICAL_PORT_LIMIT = 16 };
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
    uint32_t route_revision, route_events;
} module_context;

enum { MODULE_ROUTE_CHANGED = 1, MODULE_INPUT_GAP = 2, MODULE_ROUTE_ROLLBACK = 4 };
static inline uint32_t module_route_events(const module_context *c) {
    return c && c->size >= sizeof(*c) && c->services && (c->services->features & MODULE_ROUTE_EVENTS)
        ? c->route_events : 0;
}

typedef uint32_t module_port_id;

static inline bool module_gpio_read(const module_context *context, module_port_id port, bool *level) {
    if (!context || !level || !context->services || context->size < offsetof(module_context, route_revision) ||
        context->services->abi < 4 || !(context->services->features & MODULE_LOGICAL_GPIO) ||
        port >= MODULE_LOGICAL_PORT_LIMIT || port >= context->port_count ||
        !(context->input_ports & (UINT32_C(1) << port))) return false;
    *level = (context->inputs & (UINT32_C(1) << port)) != 0;
    return true;
}

static inline bool module_gpio_write(module_context *context, module_port_id port, bool level) {
    if (!context || !context->services || context->size < offsetof(module_context, route_revision) ||
        context->services->abi < 4 || !(context->services->features & MODULE_LOGICAL_GPIO) ||
        port >= MODULE_LOGICAL_PORT_LIMIT || port >= context->port_count ||
        !(context->output_ports & (UINT32_C(1) << port))) return false;
    uint32_t mask = UINT32_C(1) << port;
    if (level) context->outputs |= mask;
    else context->outputs &= ~mask;
    return true;
}

// Logical device indices follow the manifest. RX is a read-only batch,
// TX is queued for publication at callback completion.
static inline module_device *module_device_at(const module_context *c, uint32_t id, uint32_t kind) {
    if (!c || c->size < offsetof(module_context, stream_us) || !c->devices || id >= c->device_count ||
        c->devices[id].kind != kind) return NULL;
    return &c->devices[id];
}

static inline bool module_pwm_write(module_context *c, uint32_t id, uint32_t duty) {
    module_device *d = module_device_at(c,id,MODULE_PWM);
    if (!d || duty > 10000) return false;
    d->duty = duty;
    return true;
}

static inline bool module_pwm_read(const module_context *c, uint32_t id, uint32_t *duty) {
    const module_device *d = module_device_at(c,id,MODULE_PWM);
    if (!d || !duty) return false;
    *duty = d->duty;
    return true;
}

static inline bool module_uart_read(const module_context *c, uint32_t id, unsigned index, uint8_t *byte) {
    const module_device *d = module_device_at(c,id,MODULE_UART);
    if (!byte || !d || index >= 32 || index >= d->rx_count) return false;
    *byte = (uint8_t)d->rx[index];
    return true;
}

static inline bool module_device_enqueue(module_device *d, uint16_t word) {
    if (!d || d->tx_count >= 32 || d->tx_count >= d->writable) return false;
    d->tx[d->tx_count++] = word;
    return true;
}

static inline bool module_uart_write(module_context *c, uint32_t id, uint8_t byte) {
    return module_device_enqueue(module_device_at(c,id,MODULE_UART),byte);
}

static inline bool module_spi_transfer(module_context *c, uint32_t id, uint16_t word) {
    module_device *d = module_device_at(c,id,MODULE_SPI);
    return module_device_enqueue(d ? d : module_device_at(c,id,MODULE_SPI_PERIPHERAL),word);
}

static inline bool module_stream_write(module_context *c, const uint32_t *words, uint32_t count) {
    if (!c || !words || !count || count > MODULE_STREAM_WORDS || !c->services ||
        c->services->size < sizeof(module_services) || !(c->services->features & MODULE_STREAM)) return false;
    uint32_t *buffer = c->services->reserve();
    if (!buffer) return false;
    for (uint32_t i=0;i<count;++i) buffer[i]=words[i];
    return c->services->submit(count);
}

static inline const module_edge *module_stream_read(const module_context *c, unsigned index) {
    return c && c->size >= offsetof(module_context,devices) && c->services &&
        (c->services->features & MODULE_EDGES) && c->edges && index < c->edge_count ? &c->edges[index] : NULL;
}

#ifdef __cplusplus
extern "C"
#endif
uint32_t module_main(module_context *, uint32_t phase);
#endif
