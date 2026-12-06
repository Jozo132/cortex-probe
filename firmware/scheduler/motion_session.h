#ifndef PROBE_MOTION_SESSION_H
#define PROBE_MOTION_SESSION_H

#include <stdbool.h>
#include <stdint.h>

enum { PROBE_TRANSITION_CAPACITY = 32 };

typedef struct {
    uint32_t tick, mask, levels;
} probe_pin_transition;

typedef struct {
    probe_pin_transition entries[PROBE_TRANSITION_CAPACITY];
    unsigned head, count;
} probe_transition_queue;

bool probe_transition_push(probe_transition_queue *queue, probe_pin_transition transition);
bool probe_transition_pop_due(probe_transition_queue *queue, uint32_t tick, probe_pin_transition *transition);

typedef struct {
    uint32_t step, direction, encoder_a, encoder_b;
    uint32_t setup_ticks, hold_ticks, response_ticks, encoder_spacing_ticks;
} probe_motion_config;

typedef struct {
    int64_t position;
    uint32_t period_ticks, invalid, last_tick;
    unsigned code;
    int direction;
    bool saw_edge;
} probe_quadrature_decoder;

void probe_quadrature_init(probe_quadrature_decoder *decoder, bool a, bool b);
void probe_quadrature_sample(probe_quadrature_decoder *decoder, uint32_t tick, bool a, bool b);

typedef struct {
    int64_t signed_steps;
    uint32_t steps, setup_violations, hold_violations, overruns;
    uint32_t last_high_ticks, last_period_ticks;
} probe_motion_result;

typedef struct {
    probe_motion_config config;
    probe_motion_result result;
    probe_transition_queue output;
    uint32_t levels, last_tick, last_direction, last_step, last_output;
    unsigned phase;
    bool saw_sample, saw_direction, saw_step, saw_output, high_started, hold_pending, failed;
} probe_motion_session;

bool probe_motion_init(probe_motion_session *session, const probe_motion_config *config, uint32_t initial_levels);
bool probe_motion_decode(probe_motion_session *session, uint32_t tick, uint32_t levels, int *direction);
bool probe_motion_generate(probe_motion_session *session, uint32_t tick, int direction);
bool probe_motion_sample(probe_motion_session *session, uint32_t tick, uint32_t levels);

enum { PROBE_LOGIC_MIN_TICKS = 2, PROBE_LOGIC_MAX_TICKS = 62500 };

typedef struct {
    uint32_t period, width;
    bool direction;
} probe_pwm_parameters;

typedef struct {
    uint32_t pwm, direction, active_high;
} probe_pwm_pins;

typedef struct {
    uint32_t levels, observed_ticks, pwm_edges, direction_edges;
    uint32_t period, width, direction_after_pwm, pwm_after_direction;
    bool period_known, width_known, duty_known, after_known, before_known, coincident;
} probe_pwm_result;

typedef struct {
    probe_pwm_pins pins;
    probe_pwm_parameters next;
    probe_pwm_result result;
    probe_transition_queue output;
    uint32_t first, last_pwm, last_direction, rise, cycle_width, boundary;
    bool sampled, saw_rise, complete_width, generating;
} probe_pwm_session;

bool probe_pwm_init(probe_pwm_session *session, probe_pwm_pins pins, const probe_pwm_parameters *parameters);
bool probe_pwm_update(probe_pwm_session *session, probe_pwm_parameters parameters);
void probe_pwm_capture(probe_pwm_session *session, uint32_t tick, uint32_t levels);
bool probe_pwm_schedule(probe_pwm_session *session, uint32_t tick);

enum { PROBE_BRIDGE_LEGS = 5 };

typedef struct {
    uint32_t high, low, active_high;
    uint32_t phase, width, low_to_high, high_to_low;
} probe_bridge_leg;

typedef struct {
    uint32_t overlap, dead[2], unresolved[2], off[2], levels;
    bool known[2], saw_off[2];
} probe_bridge_result;

typedef struct {
    probe_bridge_leg legs[PROBE_BRIDGE_LEGS];
    probe_bridge_result result[PROBE_BRIDGE_LEGS];
    uint32_t due[PROBE_BRIDGE_LEGS], period, pins, inactive;
    uint32_t first, observed_ticks, change_tick, changes;
    uint8_t next[PROBE_BRIDGE_LEGS];
    unsigned count;
    bool sampled, scheduled;
} probe_bridge_session;

bool probe_bridge_init(probe_bridge_session *session, const probe_bridge_leg *legs, unsigned count, uint32_t period);
void probe_bridge_capture(probe_bridge_session *session, uint32_t tick, uint32_t levels);
bool probe_bridge_schedule(probe_bridge_session *session, uint32_t tick, probe_pin_transition *edge);

#endif