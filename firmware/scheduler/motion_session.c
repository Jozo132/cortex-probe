#include "scheduler/motion_session.h"

bool probe_transition_push(probe_transition_queue *queue, probe_pin_transition transition) {
    if (!transition.mask || (transition.levels & ~transition.mask)) return false;
    if (queue->count) {
        probe_pin_transition *last = &queue->entries[(queue->head + queue->count - 1) % PROBE_TRANSITION_CAPACITY];
        if (transition.tick < last->tick) return false;
        if (transition.tick == last->tick) {
            if ((last->levels ^ transition.levels) & last->mask & transition.mask) return false;
            last->mask |= transition.mask;
            last->levels |= transition.levels;
            return true;
        }
    }
    if (queue->count == PROBE_TRANSITION_CAPACITY) return false;
    queue->entries[(queue->head + queue->count) % PROBE_TRANSITION_CAPACITY] = transition;
    ++queue->count;
    return true;
}

bool probe_transition_pop_due(probe_transition_queue *queue, uint32_t tick, probe_pin_transition *transition) {
    if (!queue->count || queue->entries[queue->head].tick > tick) return false;
    *transition = queue->entries[queue->head];
    queue->head = (queue->head + 1) % PROBE_TRANSITION_CAPACITY;
    --queue->count;
    return true;
}

static bool single_pin(uint32_t mask) { return mask && !(mask & (mask - 1)); }

void probe_quadrature_init(probe_quadrature_decoder *decoder, bool a, bool b) {
    *decoder = (probe_quadrature_decoder){.code = (unsigned)a + 2u * (unsigned)b};
}

void probe_quadrature_sample(probe_quadrature_decoder *decoder, uint32_t tick, bool a, bool b) {
    static const int8_t delta[4][4] = {{0, 1, -1, 0}, {-1, 0, 0, 1}, {1, 0, 0, -1}, {0, -1, 1, 0}};
    unsigned code = (unsigned)a + 2u * (unsigned)b;
    if (code == decoder->code) return;
    int direction = delta[decoder->code][code];
    if (!direction || (decoder->saw_edge && tick <= decoder->last_tick)) {
        ++decoder->invalid;
        decoder->saw_edge = false;
        decoder->period_ticks = 0;
        decoder->direction = 0;
    } else {
        decoder->position += direction;
        decoder->period_ticks = decoder->saw_edge ? tick - decoder->last_tick : 0;
        decoder->last_tick = tick;
        decoder->direction = direction;
        decoder->saw_edge = true;
    }
    decoder->code = code;
}

bool probe_motion_init(probe_motion_session *session, const probe_motion_config *config, uint32_t initial_levels) {
    uint32_t inputs = config->step | config->direction, outputs = config->encoder_a | config->encoder_b;
    if (!single_pin(config->step) || !single_pin(config->direction) || config->step == config->direction ||
        !single_pin(config->encoder_a) || !single_pin(config->encoder_b) || config->encoder_a == config->encoder_b ||
        (inputs & outputs) || !config->response_ticks || !config->encoder_spacing_ticks) return false;
    *session = (probe_motion_session){.config = *config, .levels = initial_levels & inputs};
    return true;
}

static bool fail(probe_motion_session *session) {
    session->failed = true;
    ++session->result.overruns;
    session->output.count = 0;
    return false;
}

bool probe_motion_decode(probe_motion_session *session, uint32_t tick, uint32_t levels, int *direction) {
    *direction = 0;
    const probe_motion_config *config = &session->config;
    if (session->failed) return false;
    if (session->saw_sample && tick <= session->last_tick) return fail(session);
    session->saw_sample = true;
    session->last_tick = tick;
    levels &= config->step | config->direction;
    uint32_t changed = levels ^ session->levels;
    session->levels = levels;
    if (changed & config->direction) {
        if (session->hold_pending && tick - session->last_step < config->hold_ticks) ++session->result.hold_violations;
        session->hold_pending = false;
        session->last_direction = tick;
        session->saw_direction = true;
    }
    if (!(changed & config->step)) return true;
    if (!(levels & config->step)) {
        if (session->high_started) session->result.last_high_ticks = tick - session->last_step;
        session->high_started = false;
        return true;
    }

    if (session->saw_step) session->result.last_period_ticks = tick - session->last_step;
    session->last_step = tick;
    session->saw_step = session->high_started = session->hold_pending = true;
    ++session->result.steps;
    if ((session->saw_direction && tick - session->last_direction < config->setup_ticks) || (changed & config->direction)) {
        ++session->result.setup_violations;
        return true;
    }

    *direction = (levels & config->direction) ? 1 : -1;
    session->result.signed_steps += *direction;
    return true;
}

bool probe_motion_generate(probe_motion_session *session, uint32_t tick, int direction) {
    static const unsigned gray[] = {0, 1, 3, 2};
    const probe_motion_config *config = &session->config;
    if (session->failed || (direction != -1 && direction != 1)) return false;
    probe_transition_queue *queue = &session->output;
    uint64_t first = (uint64_t)tick + config->response_ticks;
    if (session->saw_output) {
        uint64_t next = (uint64_t)session->last_output + config->encoder_spacing_ticks;
        if (first < next) first = next;
    }
    if (queue->count > PROBE_TRANSITION_CAPACITY - 4 || first + UINT64_C(3) * config->encoder_spacing_ticks > UINT32_MAX)
        return fail(session);
    for (unsigned edge = 0; edge < 4; ++edge) {
        session->phase = (session->phase + (direction > 0 ? 1u : 3u)) % 4;
        unsigned code = gray[session->phase];
        probe_pin_transition transition = {(uint32_t)(first + (uint64_t)edge * config->encoder_spacing_ticks),
            config->encoder_a | config->encoder_b,
            (code & 1 ? config->encoder_a : 0) | (code & 2 ? config->encoder_b : 0)};
        if (!probe_transition_push(queue, transition)) return fail(session);
        session->last_output = transition.tick;
    }
    session->saw_output = true;
    return true;
}

bool probe_motion_sample(probe_motion_session *session, uint32_t tick, uint32_t levels) {
    int direction;
    return probe_motion_decode(session, tick, levels, &direction) &&
           (!direction || probe_motion_generate(session, tick, direction));
}

static bool valid_pwm(probe_pwm_parameters parameters) {
    return parameters.period >= PROBE_LOGIC_MIN_TICKS && parameters.period <= PROBE_LOGIC_MAX_TICKS &&
        parameters.width <= parameters.period && (!parameters.width || parameters.width == parameters.period ||
        (parameters.width >= PROBE_LOGIC_MIN_TICKS && parameters.period - parameters.width >= PROBE_LOGIC_MIN_TICKS));
}

bool probe_pwm_init(probe_pwm_session *session, probe_pwm_pins pins, const probe_pwm_parameters *parameters) {
    if (!single_pin(pins.pwm) || !single_pin(pins.direction) || pins.pwm == pins.direction ||
        (pins.active_high & ~(pins.pwm | pins.direction)) || (parameters && !valid_pwm(*parameters))) return false;
    *session = (probe_pwm_session){.pins = pins, .generating = parameters != 0};
    if (parameters) session->next = *parameters;
    return true;
}

bool probe_pwm_update(probe_pwm_session *session, probe_pwm_parameters parameters) {
    if (!session->generating || !valid_pwm(parameters)) return false;
    session->next = parameters;
    return true;
}

void probe_pwm_capture(probe_pwm_session *session, uint32_t tick, uint32_t levels) {
    probe_pwm_result *result = &session->result;
    const probe_pwm_pins pins = session->pins;
    levels &= pins.pwm | pins.direction;
    uint32_t changed = result->levels ^ levels;
    result->levels = levels;
    if (!session->sampled) {
        session->sampled = true;
        session->first = tick;
        return;
    }
    result->observed_ticks = tick - session->first;
    if (changed & pins.direction) {
        result->after_known = result->pwm_edges || (changed & pins.pwm);
        result->direction_after_pwm = changed & pins.pwm ? 0 : tick - session->last_pwm;
        session->last_direction = tick;
        ++result->direction_edges;
    }
    if (!(changed & pins.pwm)) return;
    result->before_known = result->direction_edges != 0;
    result->pwm_after_direction = tick - session->last_direction;
    if ((changed & pins.direction) != 0) result->coincident = true;
    session->last_pwm = tick;
    ++result->pwm_edges;
    if ((levels & pins.pwm) == (pins.active_high & pins.pwm)) {
        if (session->saw_rise) {
            result->period = tick - session->rise;
            result->period_known = true;
            result->duty_known = session->complete_width;
            if (session->complete_width) result->width = session->cycle_width;
        }
        session->rise = tick;
        session->saw_rise = true;
        session->complete_width = false;
    } else if (session->saw_rise) {
        session->cycle_width = tick - session->rise;
        session->complete_width = true;
        if (!result->duty_known) result->width = session->cycle_width;
        result->width_known = true;
    }
}

bool probe_pwm_schedule(probe_pwm_session *session, uint32_t tick) {
    if (!session->generating || tick < session->boundary) return true;
    const probe_pwm_parameters pulse = session->next;
    const probe_pwm_pins pins = session->pins;
    const uint32_t mask = pins.pwm | pins.direction;
    const uint32_t inactive = mask ^ pins.active_high;
    const uint32_t levels = inactive ^ (pulse.width ? pins.pwm : 0) ^ (pulse.direction ? pins.direction : 0);
    if (tick > UINT32_MAX - pulse.period ||
        !probe_transition_push(&session->output, (probe_pin_transition){tick, mask, levels})) return false;
    if (pulse.width && pulse.width != pulse.period && !probe_transition_push(&session->output,
        (probe_pin_transition){tick + pulse.width, pins.pwm, inactive & pins.pwm})) return false;
    session->boundary = tick + pulse.period;
    return true;
}

bool probe_bridge_init(probe_bridge_session *session, const probe_bridge_leg *legs, unsigned count, uint32_t period) {
    if (!count || count > PROBE_BRIDGE_LEGS || period > PROBE_LOGIC_MAX_TICKS || (period && period < PROBE_LOGIC_MIN_TICKS))
        return false;
    uint32_t pins = 0, inactive = 0;
    for (unsigned index = 0; index < count; ++index) {
        const probe_bridge_leg *leg = &legs[index];
        uint32_t mask = leg->high | leg->low;
        if (!single_pin(leg->high) || !single_pin(leg->low) || leg->high == leg->low || (pins & mask) ||
            (leg->active_high & ~mask)) return false;
        if (period && (leg->phase >= period || leg->width > period ||
            ((leg->width == 0 || leg->width == period) && (leg->phase || leg->low_to_high || leg->high_to_low)) ||
            (leg->width && leg->width != period && (leg->width < PROBE_LOGIC_MIN_TICKS ||
             leg->low_to_high < PROBE_LOGIC_MIN_TICKS || leg->high_to_low < PROBE_LOGIC_MIN_TICKS ||
             (uint64_t)leg->width + leg->low_to_high + leg->high_to_low + PROBE_LOGIC_MIN_TICKS > period)))) return false;
        pins |= mask;
        inactive |= mask ^ leg->active_high;
    }
    *session = (probe_bridge_session){.period = period, .pins = pins, .inactive = inactive, .count = count};
    for (unsigned index = 0; index < count; ++index) session->legs[index] = legs[index];
    return true;
}

void probe_bridge_capture(probe_bridge_session *session, uint32_t tick, uint32_t levels) {
    if (!session->sampled) session->first = tick;
    session->observed_ticks = tick - session->first;
    uint32_t changes = 0;
    for (unsigned index = 0; index < session->count; ++index) {
        const probe_bridge_leg *leg = &session->legs[index];
        probe_bridge_result *result = &session->result[index];
        uint32_t mask = leg->high | leg->low, inactive = session->inactive & mask;
        uint32_t active = (levels & mask) ^ inactive, previous = result->levels ^ inactive;
        result->levels = levels & mask;
        if (active == mask && (!session->sampled || previous != mask)) ++result->overlap;
        if (!session->sampled) continue;
        uint32_t changed = active ^ previous;
        changes |= changed;
        const uint32_t side[] = {leg->high, leg->low};
        for (unsigned index = 0; index < 2; ++index) if (changed & side[index]) {
            result->off[index] = tick;
            result->saw_off[index] = !(active & side[index]);
        }
        for (unsigned incoming = 0; incoming < 2; ++incoming) {
            unsigned outgoing = incoming ^ 1u;
            if (!(changed & active & side[incoming])) continue;
            result->known[incoming] = false;
            if (!(active & side[outgoing]) && (changed & side[outgoing])) {
                ++result->unresolved[incoming];
            } else if (result->saw_off[outgoing]) {
                result->dead[incoming] = tick - result->off[outgoing];
                result->known[incoming] = true;
            }
            result->saw_off[outgoing] = false;
        }
    }
    if (changes) {
        session->change_tick = session->observed_ticks;
        session->changes = changes;
    }
    session->sampled = true;
}

bool probe_bridge_schedule(probe_bridge_session *session, uint32_t tick, probe_pin_transition *edge) {
    *edge = (probe_pin_transition){.tick = tick};
    if (!session->period) return true;
    if (tick > UINT32_MAX - session->period) return false;
    for (unsigned index = 0; index < session->count; ++index) {
        const probe_bridge_leg *leg = &session->legs[index];
        if (!session->scheduled) session->due[index] = tick + leg->phase;
        if (tick < session->due[index]) continue;
        if (tick != session->due[index]) return false;
        uint32_t mask = leg->high | leg->low, active = 0;
        if (leg->width == 0 || leg->width == session->period) {
            active = leg->width ? leg->high : leg->low;
            session->due[index] = UINT32_MAX;
        } else {
            const uint32_t delay[] = {leg->low_to_high, leg->width, leg->high_to_low,
                session->period - leg->low_to_high - leg->width - leg->high_to_low};
            unsigned phase = session->next[index];
            if (phase == 1) active = leg->high;
            if (phase == 3) active = leg->low;
            session->due[index] = tick + delay[phase];
            session->next[index] = (phase + 1) & 3u;
        }
        edge->mask |= mask;
        edge->levels |= (session->inactive & mask) ^ active;
    }
    session->scheduled = true;
    return true;
}