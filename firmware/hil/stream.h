#ifndef MODULE_STREAM_H
#define MODULE_STREAM_H
#include "hil/module_runtime.h"
uint16_t module_stream_start(probe_session *session, const uint8_t *manifest, const probe_hil_route *route);

void module_stream_stop(probe_resources *resources);
void module_stream_route(void);
bool module_stream_active(void);
bool module_stream_poll(void);
#endif
