#ifndef PROBE_MOTION_ROUTES_H
#define PROBE_MOTION_ROUTES_H

#include "scheduler/motion_session.h"

enum { PROBE_MOTION_ROUTES = 2 };

typedef struct {
    probe_motion_config config;
    probe_motion_session engine;
    uint32_t handle, inputs, outputs;
    unsigned initial_ab;
    bool armed;
} probe_motion_route;

typedef struct {
    probe_motion_route route[PROBE_MOTION_ROUTES];
    uint32_t next_handle;
} probe_motion_routes;

probe_motion_route *probe_motion_find(probe_motion_routes *routes, uint32_t handle);
bool probe_motion_admit_pins(const probe_motion_routes *routes, const probe_motion_route *previous,
                             uint32_t inputs, uint32_t outputs);
probe_motion_route *probe_motion_allocate(probe_motion_routes *routes, probe_motion_route *route,
                                         uint32_t inputs, uint32_t outputs);
bool probe_motion_admit(const probe_motion_routes *routes, const probe_motion_route *previous,
                        const probe_motion_config *config, unsigned initial_ab);
uint32_t probe_motion_link(probe_motion_routes *routes, probe_motion_route *route,
                           const probe_motion_config *config, unsigned initial_ab);
bool probe_motion_arm(probe_motion_route *route, uint32_t initial_levels);
void probe_motion_stop(probe_motion_route *route);

#endif