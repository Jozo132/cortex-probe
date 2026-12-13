#include "module.h"
#include "signals.h"

// Discrete plant with a hysteretic digital sensor.
static int32_t temperature;
static pulse_meter pwm;
uint32_t module_main(module_context *c, uint32_t phase) {
    const uint32_t *p = c->parameters;
    if (phase == MODULE_INIT) temperature = (int32_t)p[0];
    if (phase != MODULE_STEP) return MODULE_OK;
    pulse_sample(&pwm, c->inputs & 1, c->scheduled_us);
    int32_t heating = pwm.level ? (int32_t)p[1] : 0;
    int32_t loss = (temperature - (int32_t)p[0]) * (int32_t)p[2] / 1000;
    temperature = clamp32(temperature + heating - loss + (int32_t)p[3], -100000,500000);
    if (temperature >= (int32_t)p[4]) c->outputs = 2;
    if (temperature <= (int32_t)p[4] - (int32_t)p[5]) c->outputs = 0;
    c->results[0] = temperature;
    c->results[1] = pwm.high;
    c->results[2] = pwm.period;
    return MODULE_OK;
}
