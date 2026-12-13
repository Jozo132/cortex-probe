#include "module.h"
#include "signals.h"

static pulse_meter meters[4];
uint32_t module_main(module_context *c, uint32_t phase) {
    if (phase != MODULE_STEP) return MODULE_OK;
    if (!(c->services->features & MODULE_EDGES)) return MODULE_ERROR;
    for (unsigned i = 0; i < c->edge_count; ++i) {
        const module_edge *e = &c->edges[i];
        if (!e->offset_us) {
            meters[e->port].level = e->level;
            continue;
        }
        pulse_meter *p = &meters[e->port];
        pulse_sample(p,e->level,e->offset_us);
        c->results[2*e->port] = p->count;
        c->results[2*e->port+1] = p->high;
        c->services->emit(1+2*e->port+e->level,(uint32_t)e->offset_us);
    }
    return MODULE_OK;
}
