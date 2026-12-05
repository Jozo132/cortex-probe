#ifndef PROBE_CNC_RUN_H
#define PROBE_CNC_RUN_H

#include "protocol/dispatch.h"

bool probe_cnc_active(void);
void probe_cnc_cancel(void);
void probe_cnc_service(uint64_t now);
uint16_t probe_cnc_command(probe_gpio_lease *lease, const probe_packet *request, uint8_t *data, uint32_t *size);

#endif