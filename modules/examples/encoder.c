#include "module.h"
#include "motion.h"

static int32_t encoder, velocity;
static int64_t phase_mc;

uint32_t module_main(module_context *c, uint32_t phase) {
    const uint32_t *p = c->parameters;
    if (phase == MODULE_INIT) {
        encoder = (int32_t)p[0];
        phase_mc = encoder * 1000LL;
    }
    if (phase != MODULE_STEP) return MODULE_OK;
    velocity = slew(velocity, (int32_t)p[1], p[2]);
    phase_mc += velocity;
    if (phase_mc < -1000000000000LL || phase_mc > 1000000000000LL) return MODULE_ERROR;
    c->outputs = follow_encoder(&encoder, phase_mc / 1000, &c->results[2]);
    if (encoder % (int32_t)p[3] == 0) c->outputs |= 4;
    c->results[0] = encoder;
    c->results[1] = velocity;
    return MODULE_OK;
}
