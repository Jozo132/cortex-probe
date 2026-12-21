#ifndef PROBE_NUVOTON_ICP_H
#define PROBE_NUVOTON_ICP_H

#include "protocol/dispatch.h"

uint16_t probe_nuvoton_icp_command(probe_session *session, uint8_t data, uint8_t clock, uint8_t reset, const probe_packet *request,
                                   uint8_t *reply, uint32_t *size);
void probe_nuvoton_icp_release(probe_resources *resources);

#endif
