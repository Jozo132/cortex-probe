#ifndef PROBE_WCH_SWIO_H
#define PROBE_WCH_SWIO_H

#include "protocol/dispatch.h"

uint16_t probe_wch_swio_command(probe_session *, const probe_packet *, uint8_t *, uint32_t *);
void probe_wch_swio_release(probe_resources *);

#endif
