#ifndef PROBE_HIL_DEVICES_H
#define PROBE_HIL_DEVICES_H
#include "hil/module_runtime.h"

uint16_t module_devices_start(probe_session *session, const uint8_t *manifest, const probe_hil_route *route);
void module_devices_stop(probe_resources *resources);
void module_devices_poll(void);
bool module_devices_submit(void);
bool module_devices_publish(uint16_t mask, uint16_t levels);
#endif
