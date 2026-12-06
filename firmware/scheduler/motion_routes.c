#include "scheduler/motion_routes.h"

probe_motion_route *probe_motion_find(probe_motion_routes *routes, uint32_t handle) {
    if (handle) for (unsigned index = 0; index < PROBE_MOTION_ROUTES; ++index)
        if (routes->route[index].handle == handle) return &routes->route[index];
    return 0;
}

bool probe_motion_admit(const probe_motion_routes *routes, const probe_motion_route *previous,
                        const probe_motion_config *config, unsigned initial_ab) {
    probe_motion_session check;
    return initial_ab <= 3 && probe_motion_init(&check, config, 0) &&
        probe_motion_admit_pins(routes, previous, config->step | config->direction, config->encoder_a | config->encoder_b);
}

bool probe_motion_admit_pins(const probe_motion_routes *routes, const probe_motion_route *previous,
                             uint32_t inputs, uint32_t outputs) {
    if (routes->next_handle == UINT32_MAX) return false;
    bool space = previous != 0;
    for (unsigned index = 0; index < PROBE_MOTION_ROUTES; ++index) {
        const probe_motion_route *other = &routes->route[index];
        if (other == previous) continue;
        if (!other->handle) { space = true; continue; }
        uint32_t other_in = other->inputs, other_out = other->outputs;
        if ((outputs & (other_in | other_out)) || (inputs & other_out)) return false;
    }
    return space;
}

uint32_t probe_motion_link(probe_motion_routes *routes, probe_motion_route *route,
                           const probe_motion_config *config, unsigned initial_ab) {
    if (!probe_motion_admit(routes, route, config, initial_ab)) return 0;
    route = probe_motion_allocate(routes, route, config->step | config->direction, config->encoder_a | config->encoder_b);
    if (!route) return 0;
    route->config = *config;
    route->initial_ab = initial_ab;
    return route->handle;
}

probe_motion_route *probe_motion_allocate(probe_motion_routes *routes, probe_motion_route *route,
                                         uint32_t inputs, uint32_t outputs) {
    if (!probe_motion_admit_pins(routes, route, inputs, outputs) || (route && route->armed)) return 0;
    if (!route) for (unsigned index = 0; index < PROBE_MOTION_ROUTES; ++index)
        if (!routes->route[index].handle) { route = &routes->route[index]; break; }
    *route = (probe_motion_route){.handle = ++routes->next_handle, .inputs = inputs, .outputs = outputs};
    return route;
}

bool probe_motion_arm(probe_motion_route *route, uint32_t initial_levels) {
    static const unsigned phases[] = {0, 1, 3, 2};
    if (!route->handle || route->armed || !probe_motion_init(&route->engine, &route->config, initial_levels)) return false;
    route->engine.phase = phases[route->initial_ab];
    route->armed = true;
    return true;
}

void probe_motion_stop(probe_motion_route *route) {
    route->armed = false;
    route->engine.output.count = 0;
}