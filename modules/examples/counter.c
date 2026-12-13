#include "module.h"

static uint32_t count = 10;
static uint32_t messages;
uint32_t module_main(module_context *c, uint32_t phase) {
    if (phase != MODULE_STEP) return MODULE_OK;
    count += c->parameters[0];
    if (c->has_message) {
        ++messages;
        c->services->emit(2, c->message);
    }
    c->results[0] = count;
    c->results[1] = messages;
    c->services->emit(1, count);
    return MODULE_OK;
}
