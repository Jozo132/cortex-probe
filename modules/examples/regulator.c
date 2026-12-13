#include "module.h"
#include "signals.h"

static int32_t previous, integral, derivative, measurement;

uint32_t module_main(module_context *c, uint32_t phase) {
    if (phase != MODULE_STEP) return MODULE_OK;
    const uint32_t *p = c->parameters;
    // A message supplies a normalized sensor sample for this iteration.
    measurement = c->has_message ? clamp32(c->message, 0, 10000) : (c->inputs & 1) * 10000;
    int32_t error = (int32_t)p[0] - measurement + (int32_t)p[7];
    int32_t weight = p[5];
    derivative = ((error - previous) * weight + derivative * (1000 - weight)) / 1000;
    previous = error;
    int32_t limit = p[6], imax = p[4];
    integral = clamp32(integral, -imax, imax);
    int32_t change = error * (int32_t)p[2] / 100;
    int32_t candidate = clamp32(integral + change, -imax, imax);
    int32_t raw = (error * (int32_t)p[1] + derivative * (int32_t)p[3]) / 100 + candidate;
    if ((raw <= limit || change < 0) && (raw >= 0 || change > 0)) integral = candidate;
    c->results[0] = error;
    c->results[1] = integral;
    c->results[2] = derivative;
    c->results[3] = c->devices[0].duty = clamp32(raw, 0, limit);
    return MODULE_OK;
}
