#include "module.h"
uint32_t module_main(module_context *c, uint32_t phase) {
    if (phase != MODULE_STEP) return MODULE_OK;
    if (!module_pwm_write(c,0,c->parameters[0])) return MODULE_ERROR;
    c->results[0] = c->devices[0].rate;
    return MODULE_OK;
}
