#include "module.h"
#include "signals.h"

// Milli-degrees and per-tick coefficients in parts per thousand.
static int32_t temperature, sensor;
static regulator control;
uint32_t module_main(module_context *c, uint32_t phase) {
    const uint32_t *p = c->parameters;
    if (phase == MODULE_INIT) temperature = sensor = (int32_t)p[0];
    if (phase != MODULE_STEP) return MODULE_OK;
    int32_t error = (int32_t)p[1] - sensor;
    int32_t heat = pid_step(&control, error, p[2], p[3], p[4], 1000000);
    heat = clamp32(heat, 0, 1000000);
    int32_t loss = (int32_t)p[5] * (temperature - (int32_t)p[0]);
    temperature = clamp32(temperature + (heat - loss) / 1000 + (int32_t)p[6], -100000, 500000);
    sensor += (temperature - sensor) * (int32_t)p[7] / 1000;
    c->results[0] = temperature;
    c->results[1] = sensor;
    c->results[2] = heat;
    if (!(c->tick % 10)) c->services->emit(1, sensor);
    return MODULE_OK;
}
