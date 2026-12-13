#ifndef CORTEX_MODULE_H
#define CORTEX_MODULE_H
#include <stdint.h>
#include <stdbool.h>

enum { MODULE_INIT, MODULE_START, MODULE_STEP, MODULE_STOP, MODULE_RESET, MODULE_DESTROY };
enum { MODULE_OK, MODULE_DONE, MODULE_ERROR };
enum { MODULE_GPIO = 1, MODULE_EVENTS = 2, MODULE_TUNNEL = 4, MODULE_EDGES = 8,
       MODULE_HAS_UART = 16, MODULE_HAS_PWM = 32, MODULE_HAS_SPI = 64 };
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
} module_context;

#ifdef __cplusplus
extern "C"
#endif
uint32_t module_main(module_context *, uint32_t phase);
#endif
