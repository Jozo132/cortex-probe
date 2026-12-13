#ifndef PROBE_SCHEDULER_EDGE_CAPTURE_H
#define PROBE_SCHEDULER_EDGE_CAPTURE_H

#include "safety/session.h"

enum { EDGE_CAPTURE_EMPTY, EDGE_CAPTURE_INITIAL, EDGE_CAPTURE_EDGE, EDGE_CAPTURE_OVERFLOW, EDGE_CAPTURE_EXPIRED };
enum { EDGE_CAPTURE_LIMIT = 4, EDGE_CAPTURE_RESOLUTION_US = 4 };

uint16_t probe_edge_capture_start(probe_session *session, const uint8_t *pins, uint8_t count, uint64_t deadline);
uint8_t probe_edge_capture_next(uint32_t *endpoint, uint32_t *level, uint32_t *timestamp);
uint16_t probe_edge_stream_start(probe_session *session, const uint8_t *pins, uint8_t count);
uint8_t probe_edge_stream_next(uint32_t *endpoint, uint32_t *level, uint64_t *timestamp);
void probe_edge_capture_stop(void);

#endif