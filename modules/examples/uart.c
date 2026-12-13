#include "module.h"

uint32_t module_main(module_context *c, uint32_t phase) {
    if (phase != MODULE_STEP) return MODULE_OK;
    module_device *uart = c->devices;
    for (unsigned i=0;i<uart->rx_count;++i) {
        uint8_t byte;
        if (!module_uart_read(c,0,i,&byte) || !module_uart_write(c,0,byte ^ c->parameters[0]))
            return MODULE_ERROR;
        c->results[0]++;
        c->results[1] = uart->rx[i];
    }
    c->results[2] = uart->errors;
    c->results[3] = uart->rate;
    return MODULE_OK;
}
