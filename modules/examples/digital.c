#include "module.h"
#include "signals.h"

static pulse_meter input;
uint32_t module_main(module_context *c, uint32_t phase) {
    if (phase != MODULE_STEP) return MODULE_OK;
    if (c->has_message && c->message == 1) return MODULE_ERROR;
    if (pulse_sample(&input, c->inputs & 1, c->time_us)) c->services->emit(1, input.count);
    c->outputs = (input.level ^ c->parameters[0]) << 1;
    c->results[0] = input.count;
    c->results[1] = input.high;
    c->results[2] = input.period;
    return MODULE_OK;
}
