#ifndef PROBE_CAPTURE_H
#define PROBE_CAPTURE_H

#include "protocol/dispatch.h"

uint16_t probe_capture_command(probe_resources *resources, const probe_packet *request,
                               uint8_t *reply, size_t capacity, uint32_t *reply_size);
void probe_capture_service(probe_resources *resources);
void probe_capture_cancel(probe_resources *resources);
void probe_capture_cancel_finite(probe_resources *resources);

#endif