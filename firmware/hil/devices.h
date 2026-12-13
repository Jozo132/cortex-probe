#ifndef PROBE_HIL_DEVICES_H
#define PROBE_HIL_DEVICES_H
#include "hil/module_runtime.h"

uint16_t module_devices_start(probe_session *session, const uint8_t *manifest, const probe_hil_route *route);
void module_devices_stop(probe_resources *resources);
void module_devices_poll(void);
bool module_devices_submit(void);
bool module_devices_publish(uint32_t mask, uint32_t levels);
typedef struct {
    uint64_t last_rx_us[4];
    uint32_t errors[4], duty[4];
} module_device_checkpoint;
bool module_devices_quiesce(module_device_checkpoint *point);
bool module_devices_resume(probe_session *session, const uint8_t *manifest, const probe_hil_route *route,
                           const module_device_checkpoint *point);
#endif
