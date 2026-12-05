#include "cnc_plant.h"

bool cnc_plant_init(cnc_plant *plant, const cnc_plant_config configs[CNC_AXES]) {
    for (unsigned axis = 0; axis < CNC_AXES; ++axis) {
        const cnc_plant_config *config = &configs[axis];
        if (!config->acceleration || !config->max_speed || config->max_speed > CNC_EDGE_UNIT ||
            !config->edges_per_step || (unsigned)config->disturbance > CNC_DROPOUT || config->miss_percent > 100)
            return false;
    }
    *plant = (cnc_plant){0};
    for (unsigned axis = 0; axis < CNC_AXES; ++axis) {
        plant->axes[axis].config = configs[axis];
        plant->axes[axis].random = configs[axis].seed ? configs[axis].seed : 1;
    }
    return true;
}

bool cnc_plant_accept_step(cnc_plant *plant, unsigned axis, bool forward) {
    if (axis >= CNC_AXES) return false;
    cnc_plant_axis *motor = &plant->axes[axis];
    if (motor->count == CNC_PLANT_QUEUE) {
        ++motor->overruns;
        return false;
    }
    int direction = forward ? 1 : -1;
    motor->commanded += direction;
    motor->queue[(motor->head + motor->count) % CNC_PLANT_QUEUE] =
        (cnc_plant_step){plant->tick + motor->config.delay_ticks, direction};
    ++motor->count;
    return true;
}

static uint32_t random_next(uint32_t value) {
    value ^= value << 13;
    value ^= value >> 17;
    return value ^ (value << 5);
}

static int32_t approach(int32_t actual, int32_t desired, int32_t acceleration) {
    int32_t delta = desired - actual;
    if (delta > acceleration) delta = acceleration;
    if (delta < -acceleration) delta = -acceleration;
    return actual + delta;
}

static int32_t stopping_distance(int32_t speed, int32_t acceleration) {
    int32_t ticks = (speed + acceleration - 1) / acceleration;
    return ticks * speed - acceleration * ticks * (ticks - 1) / 2;
}

static int32_t next_velocity(const cnc_plant_axis *motor, int32_t acceleration, bool stalled) {
    int64_t distance = motor->goal - motor->shaft;
    int32_t direction = (distance > 0) - (distance < 0);
    int32_t speed = direction * motor->velocity;
    if (!direction || speed < 0 || stalled) return approach(motor->velocity, 0, acceleration);
    int64_t remaining = distance * direction;
    int32_t low = speed > acceleration ? speed - acceleration : 0;
    int32_t high = approach(speed, motor->config.max_speed, acceleration);
    while (low < high) {
        int32_t mid = low + (high - low + 1) / 2;
        if (stopping_distance(mid, acceleration) <= remaining) low = mid;
        else high = mid - 1;
    }
    return low * direction;
}

static bool tick_axis(cnc_plant_axis *motor, uint64_t tick) {
    const cnc_plant_config *config = &motor->config;
    cnc_disturbance disturbance = tick >= config->start_tick &&
        tick - config->start_tick < config->duration_ticks ? config->disturbance : CNC_UNDISTURBED;
    while (motor->count && motor->queue[motor->head].due <= tick) {
        cnc_plant_step step = motor->queue[motor->head];
        motor->head = (motor->head + 1) % CNC_PLANT_QUEUE;
        --motor->count;
        motor->random = random_next(motor->random);
        if (disturbance != CNC_MISSED_STEP || motor->random % 100 >= config->miss_percent)
            motor->goal += (int64_t)step.direction * config->edges_per_step * CNC_EDGE_UNIT;
    }
    int32_t acceleration = config->acceleration;
    if (disturbance == CNC_LOAD) acceleration = (acceleration + 3) / 4;
    motor->velocity = next_velocity(motor, acceleration, disturbance == CNC_STALL);
    int64_t before = motor->shaft / CNC_EDGE_UNIT;
    motor->shaft += motor->velocity;
    int64_t after = motor->shaft / CNC_EDGE_UNIT;
    if (disturbance == CNC_DROPOUT || before == after) return false;
    int edge = after > before ? 1 : -1;
    motor->encoder += edge;
    motor->phase = (motor->phase + (edge > 0 ? 1u : 3u)) % 4;
    return true;
}

uint8_t cnc_plant_tick(cnc_plant *plant) {
    uint8_t changed = 0;
    for (unsigned axis = 0; axis < CNC_AXES; ++axis)
        if (tick_axis(&plant->axes[axis], plant->tick)) changed |= (uint8_t)(1u << axis);
    ++plant->tick;
    return changed;
}

uint8_t cnc_plant_levels(const cnc_plant *plant) {
    static const uint8_t quadrature[] = {0, 1, 3, 2};
    uint8_t levels = 0;
    for (unsigned axis = 0; axis < CNC_AXES; ++axis)
        levels |= (uint8_t)(quadrature[plant->axes[axis].phase] << (2 * axis));
    return levels;
}