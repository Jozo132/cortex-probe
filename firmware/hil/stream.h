#ifndef MODULE_STREAM_H
#define MODULE_STREAM_H
#include "hil/module_runtime.h"
uint16_t module_stream_start(probe_session *session, const uint8_t *manifest, const probe_hil_route *route);

typedef struct {
    uint64_t elapsed;
    uint32_t levels;
} module_stream_checkpoint;
bool module_stream_idle(module_stream_checkpoint *point);
bool module_stream_resume(probe_session *session, const uint8_t *manifest, const probe_hil_route *route,
                          const module_stream_checkpoint *point);
void module_stream_stop(probe_resources *resources);
void module_stream_route(void);
bool module_stream_active(void);
bool module_stream_poll(void);
#endif
