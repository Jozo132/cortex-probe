#ifndef CNC_AXIS_H
#define CNC_AXIS_H
#include "signals.h"

// Single-axis qualification model, 100 counts/mm, F in mm/min.
// G90/G91 are block-local. Commands are accepted only at rest.
typedef struct {
    int32_t origin, goal, sent;
    uint32_t start, duration, rise, late, pulses;
    bool high, positive, moving;
} trajectory;

static inline bool plan_line(trajectory *m, const char *s, uint32_t now) {
    int32_t x = 0, feed = 0;
    bool relative = false, motion = false, have_x = false;
    if (m->moving || m->high) return false;
    while (*s) {
        char key = *s++;
        if (key == ' ') continue;
        int sign = 1;
        if (*s == '-' || *s == '+') sign = *s++ == '-' ? -1 : 1;
        if (*s < '0' || *s > '9') return false;
        int v = 0;
        while (*s >= '0' && *s <= '9') {
            if (v > 30000) return false;
            v = v * 10 + *s++ - '0';
        }
        if (key == 'X' && !have_x) {
            v *= 100;
            if (*s == '.') {
                ++s;
                for (int scale = 10; scale && *s >= '0' && *s <= '9'; scale /= 10)
                    v += (*s++ - '0') * scale;
            }
            x = sign * v;
            have_x = true;
        } else if (key == 'F' && !feed && sign > 0) feed = v;
        else if (key == 'G' && sign > 0) {
            if (v == 1) motion = true;
            else if (v == 90 || v == 91) relative = v == 91;
            else if (v != 21) return false;
        } else return false;
    }
    if (relative) x += m->sent;
    int32_t delta = x - m->sent;
    if (!motion || !have_x || feed < 1 || feed > 300000 || x < -1000000 || x > 1000000 ||
        !delta || delta < -2000 || delta > 2000) return false;
    // Peak derivative of 10u^3 - 15u^4 + 6u^5 is 1.875 at u=0.5.
    uint32_t duration = ((delta < 0 ? -delta : delta) * 1125000u + feed - 1) / feed;
    if (duration > 60000000) return false;
    m->duration = duration;
    m->start = now;
    m->origin = m->sent;
    m->goal = x;
    m->positive = delta > 0;
    m->moving = true;
    return true;
}

static inline uint32_t profile_q16(uint32_t elapsed, uint32_t duration) {
    if (elapsed >= duration) return 65536;
    // Evaluate the lower half only, then reflect to preserve symmetry.
    bool reflect = elapsed > duration / 2;
    uint32_t t = reflect ? duration - elapsed : elapsed;
    uint32_t u = t < 65536 ? (t << 16) / duration : ((uint64_t)t << 16) / duration;
    int64_t q = 10 * 65536 - 15 * u + ((6LL * u * u) >> 16);
    for (unsigned i = 0; i < 3; ++i) q = (q * u + 32768) >> 16;
    return reflect ? 65536 - q : q;
}

static inline unsigned crossing_us(unsigned i, unsigned n, unsigned duration) {
    unsigned lo = 0, hi = 65536;
    while (lo < hi) {
        unsigned u = (lo + hi) / 2;
        if (profile_q16(u,65536) * n < (2*i+1)*32768) lo = u+1;
        else hi = u;
    }
    return ((uint64_t)lo * duration + 32768) >> 16;
}

static inline uint32_t pulse_output(trajectory *m, uint32_t now, uint32_t width) {
    if (m->high) {
        if (now - m->rise >= width) m->high = false;
    } else if (m->moving && now - m->start >= width &&
               (!m->pulses || now - m->rise >= 2 * width)) {
        uint32_t fraction = profile_q16(now - m->start, m->duration);
        int delta = m->goal - m->origin;
        int due = ((delta < 0 ? -delta : delta) * fraction + 32768) >> 16;
        int pending = due - (m->positive ? m->sent - m->origin : m->origin - m->sent);
        if (pending > 0) {
            if ((unsigned)pending > 1 + m->late) m->late = pending - 1;
            m->sent += m->positive ? 1 : -1;
            m->rise = now;
            m->high = true;
            ++m->pulses;
        }
        if (m->sent == m->goal && now - m->start >= m->duration) m->moving = false;
    }
    return 2u * m->positive + m->high;
}

typedef struct {
    int32_t demand, position, velocity, encoder, peak;
    bool high;
    uint32_t last;
} drive;

// Damped second-order servo. Units are millicounts and milliseconds.
// A bounded opposing torque is applied while moving. Retain the fractional
// position and deliver at most one Gray transition per integration step.
static inline uint32_t drive_output(drive *d, uint32_t pins, uint32_t now, int load) {
    if ((pins & 1) && !d->high) d->demand += (pins & 2) ? 1 : -1;
    d->high = pins & 1;
    uint32_t dt = now - d->last;
    if (dt > 6000) d->last = now - 6000;
    while (now - d->last >= 100) {
        d->last += 100;
        int error = d->demand * 1000 - d->position;
        int torque = clamp32(error / 2 - d->velocity, -3000, 3000);
        int drag = clamp32(d->velocity, -load, load);
        d->velocity = clamp32(d->velocity + (torque - drag) / 10, -20000, 20000);
        d->position += d->velocity / 10;
    }
    if (dt >= 100) {
        int target = (d->position + (d->position < 0 ? -500 : 500)) / 1000;
        d->encoder += (target > d->encoder) - (target < d->encoder);
    }
    int lag = d->demand - d->encoder;
    if (lag < 0) lag = -lag;
    if (lag > d->peak) d->peak = lag;
    return quadrature_code(d->encoder);
}
#endif
