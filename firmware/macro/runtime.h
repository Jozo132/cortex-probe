#ifndef PROBE_MACRO_RUNTIME_H
#define PROBE_MACRO_RUNTIME_H

#include "protocol/dispatch.h"

void probe_macro_init(void);
bool probe_macro_active(void);
void probe_macro_cancel(probe_resources *resources);
void probe_macro_service(probe_resources *resources, uint64_t now);
uint16_t probe_macro_command(probe_session *, const probe_gpio_io *, const probe_packet *, uint8_t *, uint32_t *, uint64_t);

#endif