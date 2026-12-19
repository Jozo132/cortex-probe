#ifndef PROBE_SWIO_ARDULINK_H
#define PROBE_SWIO_ARDULINK_H

#include "protocol/dispatch.h"

bool probe_ardulink_service(probe_state *state, uint8_t interface, uint64_t now);
void probe_ardulink_reset(void);

#endif
