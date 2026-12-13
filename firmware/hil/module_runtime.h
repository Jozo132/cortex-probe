#ifndef PROBE_MODULE_RUNTIME_H
#define PROBE_MODULE_RUNTIME_H
#include "../../modules/include/module.h"
#include "protocol/dispatch.h"
#include "hil/route.h"

typedef struct {
    uint8_t bytes[512];
    uint16_t first, count;
} module_fifo;

typedef struct {
    module_context context;
    module_services services;
    module_fifo rx, tx;
    module_edge edges[MODULE_STREAM_BATCH];
    uint8_t ports[4], edge_ports;
    bool capturing;
    uint64_t capture_epoch, capture_offset;
    uint64_t limit, duration_end, elapsed, maximum, jitter;
    uint64_t patch_tick, patch_time, applied_tick, applied_time;
    uint32_t values[8], sequence, dropped;
    uint8_t events[64][32];
    uint8_t first, count;
    bool pending, initialized, done, event_only;
} module_runtime;

extern module_runtime instance;
void module_prepare(uint32_t id, uint32_t period, uint32_t *parameters, uint32_t *results, bool tunnel,
                    const probe_hil_route *route);
bool module_update(const uint8_t *manifest, const probe_hil_route *route, uint32_t inputs, uint32_t *outputs,
                   uint64_t now, uint64_t scheduled, uint64_t wall_start, bool message, uint32_t value);
bool module_rebind_baseline(const uint8_t *manifest, const probe_hil_route *route, uint32_t inputs);
uint16_t module_capture_start(probe_session *session, const uint8_t *manifest, const probe_hil_route *route);
uint8_t module_capture_service(void);
void module_cleanup(void);
uint16_t module_command(const probe_packet *request, uint8_t *reply, uint32_t *size, bool active,
                        const uint8_t *manifest);
uint32_t module_invoke(uint32_t phase);
#endif
