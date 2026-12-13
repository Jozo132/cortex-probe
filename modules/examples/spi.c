#include "module.h"
uint32_t module_main(module_context *c, uint32_t phase) {
    if (phase != MODULE_STEP) return MODULE_OK;
    module_device *spi = c->devices;
    if (c->tick == c->parameters[0]) {
        if (!module_spi_transfer(c,0,c->parameters[1])) return MODULE_ERROR;
    }
    c->results[0] += spi->rx_count;
    if (spi->rx_count) c->results[1] = spi->rx[0];
    c->results[2] = spi->errors;
    c->results[3] = spi->rate;
    return MODULE_OK;
}
