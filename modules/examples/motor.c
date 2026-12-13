#include "module.h"
#include "motion.h"

static int32_t current, velocity, encoder;
static int64_t angle_nrad;

uint32_t module_main(module_context *c, uint32_t phase) {
    if (phase != MODULE_STEP) return MODULE_OK;
    const uint32_t *p = c->parameters;
    int64_t dt = c->period_us;
    if (dt > 1000000) return MODULE_ERROR;
    int32_t voltage = (c->inputs & 1) ? (int32_t)p[0] : 0;
    if (!(c->inputs & 2)) voltage = -voltage;

    // Semi-implicit Euler. Solve the resistive and viscous terms at the
    // new state. PWM low shorts the winding (dynamic braking).
    int64_t emf_uv = (int64_t)velocity * p[3];
    int64_t inductance = 1000LL * p[2];
    current = clamp32((inductance * current + dt * (1000LL * voltage - emf_uv)) /
                      (inductance + dt * p[1]), -100000, 100000);
    int64_t torque = (int64_t)current * p[3] - (int32_t)p[6];
    int64_t inertia = 1000000LL * p[4];
    velocity = clamp32((inertia * velocity + dt * 1000 * torque) /
                       (inertia + dt * p[5]), -1000000, 1000000);
    angle_nrad += velocity * dt;
    if (angle_nrad < -800000000000000LL || angle_nrad > 800000000000000LL)
        return MODULE_ERROR;
    int32_t goal = clamp32(angle_nrad * p[7] / 6283185307LL, -1000000000, 1000000000);
    c->outputs = follow_encoder(&encoder, goal, &c->results[3]) << 2;
    c->results[0] = current;
    c->results[1] = velocity;
    c->results[2] = goal;
    return MODULE_OK;
}
