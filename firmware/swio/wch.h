#ifndef PROBE_WCH_SWIO_H
#define PROBE_WCH_SWIO_H

#include "protocol/dispatch.h"

uint16_t probe_wch_swio_begin(probe_resources *, uint8_t pin, uint32_t registers[3]);
uint16_t probe_wch_swio_transfer(bool write, uint8_t address, uint32_t *value);
uint16_t probe_wch_swio_command(probe_session *, uint8_t pin, const probe_packet *, uint8_t *, uint32_t *);
void probe_wch_swio_release(probe_resources *);

#endif
