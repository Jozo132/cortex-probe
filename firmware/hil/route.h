#ifndef PROBE_HIL_ROUTE_H
#define PROBE_HIL_ROUTE_H

#include <stdbool.h>
#include <stdint.h>

typedef uint8_t probe_module_port_id;
typedef uint8_t probe_gpio_id;
typedef uint32_t probe_module_port_mask;
typedef uint32_t probe_gpio_mask;

typedef enum {
    PROBE_HIL_PORT_INPUT,
    PROBE_HIL_PORT_OUTPUT
} probe_hil_port_direction;

enum {
    PROBE_HIL_ROUTE_PORT_LIMIT = 16, PROBE_HIL_ROUTE_GPIO_LIMIT = 32,
    PROBE_HIL_ROUTE_CAPS_VERSION = 1,
    PROBE_HIL_ROUTE_CAP_DIGITAL = 1, PROBE_HIL_ROUTE_CAP_WARM_REBIND = 2,
    PROBE_HIL_ROUTE_CAP_TRANSACTION = 4, PROBE_HIL_ROUTE_CAP_SPLIT = 8,
    PROBE_HIL_ROUTE_CAP_IDLE_STREAM = 16, PROBE_HIL_ROUTE_CAP_CAPTURE = 32,
    PROBE_HIL_ROUTE_CAP_IDLE_DEVICE = 64, PROBE_HIL_ROUTE_CAP_ENV = 128,
    PROBE_HIL_ROUTE_QUAL_UNIT_TESTED = 1
};

typedef struct {
    uint8_t port_count;
    probe_gpio_id endpoint_gpio[PROBE_HIL_ROUTE_PORT_LIMIT];
    probe_module_port_mask input_ports, output_ports;
    probe_gpio_mask input_gpios, output_gpios, claimed_gpios;
} probe_hil_route;

static inline bool probe_hil_route_bind(probe_hil_route *route, probe_module_port_id port,
                                        probe_gpio_id gpio, probe_hil_port_direction direction) {
    if (!route || port != route->port_count || port >= PROBE_HIL_ROUTE_PORT_LIMIT ||
        gpio >= PROBE_HIL_ROUTE_GPIO_LIMIT ||
        (direction != PROBE_HIL_PORT_INPUT && direction != PROBE_HIL_PORT_OUTPUT)) return false;
    uint32_t gpio_bit = UINT32_C(1) << gpio;
    if (route->claimed_gpios & gpio_bit) return false;
    route->endpoint_gpio[port] = gpio;
    route->claimed_gpios |= gpio_bit;
    if (direction == PROBE_HIL_PORT_INPUT) {
        route->input_ports |= UINT32_C(1) << port;
        route->input_gpios |= gpio_bit;
    } else {
        route->output_ports |= UINT32_C(1) << port;
        route->output_gpios |= gpio_bit;
    }
    ++route->port_count;
    return true;
}

#endif