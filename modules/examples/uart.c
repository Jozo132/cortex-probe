#include "module.h"

uint32_t module_main(module_context *c, uint32_t phase) {
    if (phase != MODULE_STEP) return MODULE_OK;
    module_device *uart = c->devices;
    for (unsigned i=0;i<uart->rx_count;++i) {
        if (uart->tx_count >= uart->writable) return MODULE_ERROR;
        uart->tx[uart->tx_count++] = uart->rx[i] ^ c->parameters[0];
        c->results[0]++;
        c->results[1] = uart->rx[i];
    }
    c->results[2] = uart->errors;
    c->results[3] = uart->rate;
    return MODULE_OK;
}
