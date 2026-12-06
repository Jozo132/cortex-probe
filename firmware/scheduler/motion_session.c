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