#ifndef PROBE_WCH_RVSWD_H
#define PROBE_WCH_RVSWD_H

#include "protocol/dispatch.h"

uint16_t probe_wch_rvswd_begin(probe_resources *resources, uint8_t data_pin, uint8_t clock_pin,
                               uint32_t registers[3]);
uint16_t probe_wch_rvswd_transfer(bool write, uint8_t address, uint32_t *value);
uint16_t probe_wch_rvswd_command(probe_session *session, uint8_t data_pin, uint8_t clock_pin,
                                 const probe_packet *request, uint8_t *reply, uint32_t *size);
void probe_wch_rvswd_release(probe_resources *resources);

#endif
