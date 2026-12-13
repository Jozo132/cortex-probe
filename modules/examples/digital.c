#include "module.h"
#include "signals.h"

static pulse_meter input;
uint32_t module_main(module_context *c, uint32_t phase) {
    if (phase != MODULE_STEP) return MODULE_OK;
    if (c->has_message && c->message == 1) return MODULE_ERROR;
    bool level;
    if (!module_gpio_read(c, 0, &level)) return MODULE_ERROR;
    if (module_route_events(c) & MODULE_INPUT_GAP) input.level = level;
    if (pulse_sample(&input, level, c->time_us)) c->services->emit(1, input.count);
    if (!module_gpio_write(c, 1, (input.level ^ c->parameters[0]) != 0)) return MODULE_ERROR;
    c->results[0] = input.count;
    c->results[1] = input.high;
    c->results[2] = input.period;
    return MODULE_OK;
}
