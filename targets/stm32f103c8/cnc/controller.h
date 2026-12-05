#ifndef CORTEX_PROBE_CNC_CONTROLLER_H
#define CORTEX_PROBE_CNC_CONTROLLER_H

#include <stdbool.h>
#include <stdint.h>

enum { CNC_CONTROL_AXES = 3, CNC_SEGMENTS = 8, CNC_CONTROL_HZ = 10000 };

typedef enum { CNC_LINE_OK, CNC_LINE_EMPTY, CNC_LINE_INVALID, CNC_LINE_FULL } cnc_line_status;

typedef struct {
    int32_t end[CNC_CONTROL_AXES];
    uint32_t ticks;
} cnc_segment;

typedef struct {
    cnc_segment segments[CNC_SEGMENTS];
    int32_t queued[CNC_CONTROL_AXES], reference[CNC_CONTROL_AXES], delta[CNC_CONTROL_AXES];
    uint32_t phase[CNC_CONTROL_AXES];
    uint32_t elapsed, feed, queue_overruns;
    uint8_t head, count, mode, correction_wait[CNC_CONTROL_AXES];
} cnc_controller;

typedef struct {
    uint8_t step, forward, correction, error;
} cnc_action;

void cnc_controller_init(cnc_controller *controller);
cnc_line_status cnc_controller_line(cnc_controller *controller, const char *line);
cnc_action cnc_controller_tick(cnc_controller *controller, const int32_t measured[CNC_CONTROL_AXES]);

#endif