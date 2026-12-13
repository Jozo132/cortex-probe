#ifndef MODULE_MOTION_H
#define MODULE_MOTION_H
#include "signals.h"

// Serialize motion without skipping Gray states. Report any undelivered
// counts so callers can reject a trace that exceeds the output bandwidth.
static inline uint32_t follow_encoder(int32_t *position, int32_t goal, uint32_t *backlog) {
    *position += (goal > *position) - (goal < *position);
    *backlog = goal - *position;
    return quadrature_code(*position);
}

static inline int32_t slew(int32_t value, int32_t goal, int32_t delta) {
    return clamp32(goal, value - delta, value + delta);
}
#endif
