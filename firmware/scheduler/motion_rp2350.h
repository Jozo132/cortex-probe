#ifndef PROBE_MOTION_RP2350_H
#define PROBE_MOTION_RP2350_H

#include "protocol/dispatch.h"

bool probe_motion_running(void);
void probe_motion_cancel(void);
void probe_motion_service(void);
uint16_t probe_motion_command(probe_session *, const probe_packet *, uint8_t *, uint32_t *, uint64_t);

#endif