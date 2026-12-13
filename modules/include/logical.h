#ifndef MODULE_LOGICAL_H
#define MODULE_LOGICAL_H
#include "module.h"
#include "signals.h"

// Pair order follows the interface, independent of binding or GPIO order.
typedef struct { module_port_id first, second; } module_pair_ports;

static inline bool module_pair_read(const module_context *c, module_pair_ports pair, uint8_t *value) {
    bool lo, hi;
    if (!value || pair.first == pair.second || !module_gpio_read(c,pair.first,&lo) ||
        !module_gpio_read(c,pair.second,&hi)) return false;
    *value = lo | (hi << 1);
    return true;
}

static inline bool module_pair_write(module_context *c, module_pair_ports pair, unsigned value) {
    if (!c || value > 3 || pair.first == pair.second) return false;
    uint32_t previous = c->outputs;
    if (!module_gpio_write(c,pair.first,value & 1)) return false;
    if (module_gpio_write(c,pair.second,value & 2)) return true;
    c->outputs = previous;
    return false;
}

static inline bool module_step_dir_read(const module_context *c, module_pair_ports pair,
                                        step_decoder *state, uint32_t width, uint32_t setup, uint32_t hold) {
    uint8_t levels;
    if (!state || !module_pair_read(c,pair,&levels)) return false;
    if (module_route_events(c) & MODULE_INPUT_GAP) {
        state->pulse.level = levels & 1;
        state->pulse.has_fall = false;
        state->pulse.rise = c->scheduled_us;
        state->direction = (levels & 2) != 0;
        state->direction_time = c->scheduled_us;
    } else {
        step_sample(state,levels & 1,levels & 2,c->scheduled_us,width,setup,hold);
    }
    return true;
}

static inline bool module_step_dir_write(module_context *c, module_pair_ports pair, bool step, bool dir) {
    return module_pair_write(c,pair,step | (dir << 1));
}

static inline bool module_encoder_read(const module_context *c, module_pair_ports pair, quadrature *state) {
    uint8_t ab;
    if (!state || !module_pair_read(c,pair,&ab)) return false;
    if (module_route_events(c) & MODULE_INPUT_GAP) state->previous = ab;
    else quadrature_sample(state,ab,4);
    return true;
}

// One sampled Gray state. The caller limits travel to one count per update.
static inline bool module_encoder_position(module_context *c, module_pair_ports pair, int64_t position) {
    return module_pair_write(c,pair,quadrature_code(position));
}
#endif
