#include "module.h"
#include "motion.h"

static pulse_meter pulse;
static int32_t goal, position, velocity, encoder, direction, slack;
static uint32_t missed;

uint32_t module_main(module_context *c, uint32_t phase) {
    if (phase != MODULE_STEP) return MODULE_OK;
    const uint32_t *p = c->parameters;
    int32_t limit = p[7];
    int32_t torque = 1000 - (int32_t)p[4] - (int32_t)p[5];
    int32_t acceleration = torque > 0 ? torque / (int32_t)p[3] : 0;
    if (acceleration > (int32_t)p[2]) acceleration = p[2];
    bool alarm = !acceleration || goal > limit || goal < -limit;
    goal = clamp32(goal, -limit, limit);
    if (pulse_sample(&pulse, c->inputs & 1, c->scheduled_us)) {
        int32_t dir = (c->inputs & 2) ? 1 : -1;
        if (direction && direction != dir) slack = p[6];
        direction = dir;
        if (alarm || goal + dir > limit || goal + dir < -limit) {
            ++missed;
            alarm = true;
        } else if (slack) --slack;
        else goal += dir;
    }
    int32_t error = goal * 1000 - position;
    velocity = acceleration ? slew(velocity, clamp32(error, -1000, 1000), acceleration) : 0;
    velocity = clamp32(velocity, error < 0 ? error : 0, error > 0 ? error : 0);
    position = clamp32(position + velocity, -limit * 1000, limit * 1000);
    c->outputs = follow_encoder(&encoder, position / 1000, &c->results[3]) << 2;
    if (alarm) c->outputs |= 16;
    c->results[0] = encoder;
    c->results[1] = clamp32((int64_t)encoder * p[0] / p[1], INT32_MIN, INT32_MAX);
    c->results[2] = velocity;
    c->results[4] = missed;
    c->results[5] = alarm;
    return MODULE_OK;
}
