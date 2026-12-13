#ifndef MODULE_SIGNALS_H
#define MODULE_SIGNALS_H
#include <stdint.h>
#include <stdbool.h>

// Timestamps describe observations. A sampled transition may be late by a
// complete sample interval. Hardware captures can feed the same decoders.
typedef struct {
    uint64_t rise, fall, high, period, count;
    bool level, has_fall;
} pulse_meter;

static inline bool pulse_sample(pulse_meter *p, bool level, uint64_t now) {
    if (level == p->level) return false;
    p->level = level;
    if (level) {
        if (p->count) p->period = now - p->rise;
        p->rise = now;
        ++p->count;
    } else {
        p->fall = now;
        p->has_fall = true;
        if (p->count) p->high = now - p->rise;
    }
    return level;
}

typedef struct {
    pulse_meter pulse;
    uint64_t direction_time, setup, hold, errors;
    int64_t position;
    bool direction;
} step_decoder;

static inline bool step_sample(step_decoder *s, bool step, bool dir, uint64_t now,
                               uint32_t minimum_width, uint32_t minimum_setup, uint32_t minimum_hold) {
    if (dir != s->direction) {
        s->direction = dir;
        s->direction_time = now;
        if (s->pulse.count) {
            s->hold = now - s->pulse.rise;
            if (s->hold < minimum_hold) ++s->errors;
        }
    }
    bool falling = s->pulse.level && !step;
    bool rising = pulse_sample(&s->pulse, step, now);
    if (falling && s->pulse.high < minimum_width) ++s->errors;
    if (rising) {
        s->setup = now - s->direction_time;
        if (s->setup < minimum_setup) ++s->errors;
        s->position += dir ? 1 : -1;
    }
    return rising;
}

typedef struct { int64_t position; uint32_t errors; uint8_t previous; } quadrature;

static inline uint8_t quadrature_code(int64_t position) {
    uint8_t phase = (uint8_t)position & 3;
    return phase ^ (phase >> 1);
}

static inline void quadrature_sample(quadrature *q, uint8_t ab, unsigned multiplier) {
    static const int8_t delta[] = {0,1,-1,0, -1,0,0,1, 1,0,0,-1, 0,-1,1,0};
    ab &= 3;
    uint8_t change = q->previous ^ ab;
    if (change == 3) ++q->errors;
    else if (multiplier == 4 || (change == 1 && (multiplier == 2 || (ab & 1))))
        q->position += delta[4 * q->previous + ab];
    q->previous = ab;
}

static inline int32_t clamp32(int64_t v, int32_t lo, int32_t hi) {
    return v < lo ? lo : v > hi ? hi : (int32_t)v;
}

typedef struct { int32_t integral, previous; } regulator;
static inline int32_t pid_step(regulator *r, int32_t error, int32_t kp, int32_t ki, int32_t kd,
                               int32_t limit) {
    int32_t candidate = clamp32(r->integral + (int64_t)ki * error, -limit, limit);
    int64_t raw = (int64_t)kp * error + candidate + (int64_t)kd * ((int64_t)error - r->previous);
    if ((raw <= limit || error < 0) && (raw >= -limit || error > 0)) r->integral = candidate;
    r->previous = error;
    return clamp32(raw, -limit, limit);
}
#endif
