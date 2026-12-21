#ifndef PROBE_MACRO_RUNTIME_H
#define PROBE_MACRO_RUNTIME_H

#include "protocol/dispatch.h"

void probe_macro_init(void);
bool probe_macro_active(void);
#if PROBE_HIL_EXPERIMENTAL
bool probe_macro_hil_active(void);
bool probe_macro_hil_imminent(uint64_t now);
#endif
void probe_macro_cancel(probe_resources *resources);
void probe_macro_service(probe_resources *resources, uint64_t now);
uint32_t probe_macro_motion_identity(void);
bool probe_macro_motion_invoke(uint32_t identity, int direction, uint32_t tick, int *command);
uint16_t probe_macro_command(probe_session *, const probe_gpio_io *, const probe_packet *, uint8_t *, uint32_t *, uint64_t);

#endif