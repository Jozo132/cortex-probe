#include "controller.h"

enum { POSITION_LIMIT = 100000, RAPID_FEED = 600000, CORRECTION_WAIT = 20, TRACKING_BAND = 2 };

void cnc_controller_init(cnc_controller *controller) {
    *controller = (cnc_controller){.feed = 60000};
}

static bool space(char value) {
    return value == ' ' || value == '\t' || value == '\r';
}

static bool digit(char value) {
    return value >= '0' && value <= '9';
}

static bool number(const char **line, int32_t *result) {
    const char *cursor = *line;
    bool negative = *cursor == '-';
    if (negative || *cursor == '+') ++cursor;
    if (!digit(*cursor)) return false;
    int32_t value = 0;
    do {
        value = 10 * value + *cursor++ - '0';
        if (value > 10000) return false;
    } while (digit(*cursor));
    value *= 100;
    if (*cursor == '.') {
        ++cursor;
        if (!digit(*cursor)) return false;
        value += 10 * (*cursor++ - '0');
        if (digit(*cursor)) value += *cursor++ - '0';
        if (digit(*cursor)) return false;
    }
    *line = cursor;
    *result = negative ? -value : value;
    return true;
}

static uint32_t ceil_sqrt(uint64_t squared) {
    uint32_t low = 0, high = 2 * POSITION_LIMIT * CNC_CONTROL_AXES;
    while (low < high) {
        uint32_t mid = low + (high - low) / 2;
        if ((uint64_t)mid * mid < squared) low = mid + 1;
        else high = mid;
    }
    return low;
}

cnc_line_status cnc_controller_line(cnc_controller *controller, const char *line) {
    cnc_segment segment = {0};
    for (unsigned axis = 0; axis < CNC_CONTROL_AXES; ++axis) segment.end[axis] = controller->queued[axis];
    uint32_t feed = controller->feed;
    uint8_t mode = controller->mode, seen = 0;
    while (*line && *line != ';' && *line != '\n') {
        if (space(*line)) { ++line; continue; }
        char word = *line++;
        if (word >= 'a' && word <= 'z') word -= 'a' - 'A';
        unsigned index = word >= 'X' && word <= 'Z' ? (unsigned)(word - 'X') : word == 'G' ? 3u : word == 'F' ? 4u : 5u;
        int32_t value;
        if (index == 5 || (seen & (1u << index)) || !number(&line, &value)) return CNC_LINE_INVALID;
        seen |= (uint8_t)(1u << index);
        if (index < CNC_CONTROL_AXES) {
            if (value < -POSITION_LIMIT || value > POSITION_LIMIT) return CNC_LINE_INVALID;
            segment.end[index] = value;
        } else if (index == 3) {
            if (value != 0 && value != 100) return CNC_LINE_INVALID;
            mode = value != 0;
        } else {
            if (value <= 0 || value > RAPID_FEED) return CNC_LINE_INVALID;
            feed = (uint32_t)value;
        }
    }
    if (!seen) return CNC_LINE_EMPTY;
    uint64_t squared = 0;
    for (unsigned axis = 0; axis < CNC_CONTROL_AXES; ++axis) {
        int64_t delta = segment.end[axis] - controller->queued[axis];
        squared += (uint64_t)(delta * delta);
    }
    if (squared) {
        uint32_t rate = mode ? feed : RAPID_FEED;
        uint64_t ticks = ((uint64_t)ceil_sqrt(squared) * 60u * CNC_CONTROL_HZ + rate - 1) / rate;
        if (ticks > UINT32_MAX - 2 * POSITION_LIMIT) return CNC_LINE_INVALID;
        if (controller->count == CNC_SEGMENTS) {
            ++controller->queue_overruns;
            return CNC_LINE_FULL;
        }
        segment.ticks = (uint32_t)ticks;
        controller->segments[(controller->head + controller->count) % CNC_SEGMENTS] = segment;
        ++controller->count;
        for (unsigned axis = 0; axis < CNC_CONTROL_AXES; ++axis) controller->queued[axis] = segment.end[axis];
    }
    controller->feed = feed;
    controller->mode = mode;
    return CNC_LINE_OK;
}

cnc_action cnc_controller_tick(cnc_controller *controller, const int32_t measured[CNC_CONTROL_AXES]) {
    cnc_action action = {0};
    bool moving = controller->count != 0;
    const cnc_segment *segment = &controller->segments[controller->head];
    if (moving && !controller->elapsed)
        for (unsigned axis = 0; axis < CNC_CONTROL_AXES; ++axis) {
            controller->delta[axis] = segment->end[axis] - controller->reference[axis];
            controller->phase[axis] = 0;
        }
    if (moving) ++controller->elapsed;
    for (unsigned axis = 0; axis < CNC_CONTROL_AXES; ++axis) {
        unsigned mask = 1u << axis;
        int32_t planned = 0;
        if (moving) {
            int32_t delta = controller->delta[axis];
            controller->phase[axis] += (uint32_t)(delta < 0 ? -delta : delta);
            if (controller->phase[axis] >= segment->ticks) {
                controller->phase[axis] -= segment->ticks;
                planned = delta < 0 ? -1 : 1;
                controller->reference[axis] += planned;
            }
        }
        if (controller->correction_wait[axis]) --controller->correction_wait[axis];
        int64_t error = (int64_t)controller->reference[axis] - planned - measured[axis];
        int32_t band = moving ? TRACKING_BAND : 0;
        int32_t direction = planned;
        if (error > band || error < -band) action.error |= (uint8_t)mask;
        if (!controller->correction_wait[axis] && (action.error & mask)) {
            int32_t correction = error > 0 ? 1 : -1;
            if (planned != correction) {
                direction += correction;
                action.correction |= (uint8_t)mask;
                controller->correction_wait[axis] = CORRECTION_WAIT;
            }
        }
        if (direction) action.step |= (uint8_t)mask;
        if (direction > 0) action.forward |= (uint8_t)mask;
    }
    if (moving && controller->elapsed == segment->ticks) {
        controller->elapsed = 0;
        controller->head = (controller->head + 1) % CNC_SEGMENTS;
        --controller->count;
        if (!controller->count)
            for (unsigned axis = 0; axis < CNC_CONTROL_AXES; ++axis)
                if (controller->correction_wait[axis] < CORRECTION_WAIT) controller->correction_wait[axis] = CORRECTION_WAIT;
    }
    return action;
}