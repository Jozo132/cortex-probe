#include "scheduler/motion_session.h"
#include "scheduler/motion_routes.h"
#include <assert.h>
#include <stddef.h>
#include <stdlib.h>

static void check_pwm(uint32_t seed) {
    const probe_pwm_pins pins = {1, 2, 2};
    probe_pwm_session pulse;
    for (unsigned vector = 0; vector < 64; ++vector) {
        seed = seed * UINT32_C(1664525) + UINT32_C(1013904223);
        uint32_t width = 2 + seed % 5, period = width + 2 + (seed >> 8) % 5;
        probe_pwm_parameters initial = {period, width, false}, next = {10, 2, true};
        assert(probe_pwm_init(&pulse, pins, &initial));
        uint32_t levels = 1;
        for (uint32_t tick = 1; tick <= period + 12; ++tick) {
            if (tick == 2) assert(probe_pwm_update(&pulse, next));
            assert(probe_pwm_schedule(&pulse, tick));
            probe_pin_transition edge;
            if (probe_transition_pop_due(&pulse.output, tick, &edge)) {
                assert(edge.tick == tick);
                levels = (levels & ~edge.mask) | edge.levels;
            }
            uint32_t expected = tick <= period ? (tick <= width ? 0u : 1u) :
                (2u | (((tick - period - 1) % 10 >= 2) ? 1u : 0u));
            assert(levels == expected);
        }
    }
    assert(!probe_pwm_init(&pulse, pins, &(probe_pwm_parameters){4, 3, false}));
    for (uint32_t level = 0; level <= 1; ++level) {
        probe_pwm_parameters constant = {8, level ? 8 : 0, false};
        assert(probe_pwm_init(&pulse, pins, &constant));
        for (uint32_t tick = 1; tick <= 16; ++tick) {
            assert(probe_pwm_schedule(&pulse, tick));
            probe_pin_transition edge;
            if (probe_transition_pop_due(&pulse.output, tick, &edge)) assert((edge.levels & 1) == (level ^ 1));
            probe_pwm_capture(&pulse, tick, level ^ 1);
        }
        assert(pulse.result.levels == (level ^ 1) && pulse.result.observed_ticks == 15 && !pulse.result.period_known);
    }
    assert(probe_pwm_init(&pulse, pins, NULL));
    const uint32_t times[] = {1, 4, 7, 8, 14, 17, 24};
    const uint32_t levels[] = {1, 0, 2, 3, 2, 3, 0};
    for (unsigned index = 0; index < 7; ++index) probe_pwm_capture(&pulse, times[index], levels[index]);
    assert(pulse.result.period == 10 && pulse.result.width == 3 && pulse.result.duty_known);
    assert(pulse.result.direction_edges == 2 && pulse.result.pwm_edges == 5 && pulse.result.coincident);
    assert(!pulse.result.direction_after_pwm && !pulse.result.pwm_after_direction);
}

static void check_bridge(uint32_t seed) {
    enum { PERIOD = 40 };
    for (unsigned count = 1; count <= PROBE_BRIDGE_LEGS; count += 2) {
        probe_bridge_leg legs[PROBE_BRIDGE_LEGS];
        for (unsigned index = 0; index < count; ++index) {
            seed = seed * UINT32_C(1664525) + UINT32_C(1013904223);
            uint32_t high = 1u << (2 * index), low = high << 1;
            legs[index] = (probe_bridge_leg){high, low, index % 2 ? high : low, index > 1 ? seed % 33 : 0,
                3 + (seed >> 16) % 12, 2 + (seed >> 26) % 4, 6 + seed % 4};
        }
        if (count == 5) {
            legs[3] = (probe_bridge_leg){.high = 64, .low = 128, .active_high = 128};
            legs[4] = (probe_bridge_leg){.high = 256, .low = 512, .active_high = 256, .width = PERIOD};
        }
        probe_bridge_session bridge, capture;
        assert(probe_bridge_init(&bridge, legs, count, PERIOD));
        assert(probe_bridge_init(&capture, legs, count, 0));
        uint32_t levels = bridge.inactive;
        probe_bridge_capture(&capture, 0, levels);
        for (uint32_t tick = 1; tick <= 4 * PERIOD; ++tick) {
            uint32_t expected = 0;
            for (unsigned index = 0; index < count; ++index) {
                const probe_bridge_leg *leg = &legs[index];
                uint32_t drive = 0, age = tick - 1;
                if (!leg->width) drive = leg->low;
                else if (leg->width == PERIOD) drive = leg->high;
                else if (age >= leg->phase) {
                    uint32_t within = (age - leg->phase) % PERIOD;
                    if (within >= leg->low_to_high && within - leg->low_to_high < leg->width) drive = leg->high;
                    else if (within >= leg->low_to_high + leg->width + leg->high_to_low) drive = leg->low;
                }
                expected |= ((leg->high | leg->low) ^ leg->active_high) ^ drive;
            }
            probe_pin_transition edge;
            assert(probe_bridge_schedule(&bridge, tick, &edge));
            uint32_t changed = expected ^ levels;
            assert(edge.tick == tick && (edge.mask & changed) == changed);
            levels = (levels & ~edge.mask) | edge.levels;
            assert(levels == expected);
            probe_bridge_capture(&capture, tick, levels);
            if (changed) assert(capture.changes == changed && capture.change_tick == tick);
        }
        for (unsigned index = 0; index < count; ++index) {
            const probe_bridge_result *result = &capture.result[index];
            assert(!result->overlap && !result->unresolved[0] && !result->unresolved[1]);
            if (legs[index].width && legs[index].width != PERIOD) {
                assert(result->known[0] && result->dead[0] == legs[index].low_to_high);
                assert(result->known[1] && result->dead[1] == legs[index].high_to_low);
            } else assert(!result->known[0] && !result->known[1]);
        }
    }
    probe_bridge_session capture;
    probe_bridge_leg leg = {.high = 1, .low = 2, .active_high = 3};
    assert(!probe_bridge_init(&capture, &leg, 6, 0));
    assert(probe_bridge_init(&capture, &leg, 1, 0));
    const uint32_t overlap[] = {2, 3, 3, 1, 2, 1};
    for (unsigned tick = 0; tick < 6; ++tick) probe_bridge_capture(&capture, tick, overlap[tick]);
    assert(capture.result[0].overlap == 1 && capture.result[0].unresolved[0] == 1 &&
           capture.result[0].unresolved[1] == 1 && !capture.result[0].known[0] && !capture.result[0].known[1]);
    assert(capture.changes == 3 && capture.change_tick == 5);
    leg.width = 4;
    leg.low_to_high = 1;
    leg.high_to_low = 3;
    assert(!probe_bridge_init(&capture, &leg, 1, 16));
}

int main(int argc, char **argv) {
    const probe_motion_config config = {1, 2, 4, 8, 3, 2, 5, 2};
    probe_motion_session session;
    assert(probe_motion_init(&session, &config, 2));
    assert(probe_motion_sample(&session, 10, 3));
    assert(probe_motion_sample(&session, 14, 2));
    assert(probe_motion_sample(&session, 20, 0));
    assert(probe_motion_sample(&session, 25, 1));
    assert(probe_motion_sample(&session, 26, 3));
    assert(probe_motion_sample(&session, 27, 2));
    assert(probe_motion_sample(&session, 28, 3));
    assert(session.result.steps == 3 && session.result.signed_steps == 0);
    assert(session.result.setup_violations == 1 && session.result.hold_violations == 1);
    assert(session.result.last_high_ticks == 2 && session.result.last_period_ticks == 3);

    const uint32_t expected[] = {4, 12, 8, 0, 8, 12, 4, 0};
    probe_pin_transition transition;
    assert(!probe_transition_pop_due(&session.output, 14, &transition));
    for (unsigned index = 0; index < 8; ++index) {
        uint32_t tick = (index < 4 ? 15 : 30) + (index % 4) * 2;
        assert(probe_transition_pop_due(&session.output, tick, &transition));
        assert(transition.tick == tick && transition.mask == 12 && transition.levels == expected[index]);
    }

    assert(probe_transition_push(&session.output, (probe_pin_transition){42, 4, 4}));
    assert(probe_transition_push(&session.output, (probe_pin_transition){42, 8, 8}));
    assert(!probe_transition_push(&session.output, (probe_pin_transition){42, 4, 0}));
    assert(probe_transition_pop_due(&session.output, 42, &transition));
    assert(transition.mask == 12 && transition.levels == 12);

    assert(probe_motion_init(&session, &config, 2));
    for (uint32_t tick = 1; tick <= 16; ++tick)
        assert(probe_motion_sample(&session, tick, tick % 2 ? 3 : 2));
    assert(!probe_motion_sample(&session, 17, 3));
    assert(session.failed && session.result.overruns == 1 && !session.output.count);
    assert(!probe_motion_sample(&session, 18, 2) && session.result.overruns == 1);
    assert(probe_motion_init(&session, &config, 2));
    assert(!probe_motion_sample(&session, UINT32_MAX - 3, 3));

    probe_quadrature_decoder decoder;
    probe_quadrature_init(&decoder, false, false);
    assert(probe_motion_init(&session, &config, 0));
    uint32_t seed = argc > 1 ? (uint32_t)strtoul(argv[1], NULL, 10) : 42;
    check_pwm(seed);
    check_bridge(seed);
    int64_t commanded = 0;
    for (unsigned index = 0; index < 128; ++index) {
        seed = seed * UINT32_C(1664525) + UINT32_C(1013904223);
        bool forward = seed >> 31;
        uint32_t tick = 32 * index;
        uint32_t direction = forward ? config.direction : 0;
        assert(probe_motion_sample(&session, tick, direction));
        assert(probe_motion_sample(&session, tick + 4, direction | config.step));
        assert(probe_motion_sample(&session, tick + 8, direction));
        unsigned edges = 0;
        while (probe_transition_pop_due(&session.output, tick + 31, &transition)) {
            assert(transition.tick == tick + 4 + config.response_ticks + edges * config.encoder_spacing_ticks);
            probe_quadrature_sample(&decoder, transition.tick, (transition.levels & config.encoder_a) != 0,
                                    (transition.levels & config.encoder_b) != 0);
            ++edges;
        }
        commanded += forward ? 1 : -1;
        assert(edges == 4 && decoder.position == 4 * commanded);
        assert(decoder.direction == (forward ? 1 : -1) && decoder.period_ticks == config.encoder_spacing_ticks);
    }
    assert(!decoder.invalid && session.result.steps == 128 && session.result.signed_steps == commanded);
    probe_quadrature_sample(&decoder, 4096, true, true);
    assert(decoder.invalid == 1 && decoder.direction == 0 && decoder.position == 4 * commanded);

    probe_motion_routes routes = {0};
    uint32_t first = probe_motion_link(&routes, NULL, &config, 0);
    probe_motion_config replacement = config;
    replacement.encoder_a = 16;
    replacement.encoder_b = 32;
    uint32_t second = probe_motion_link(&routes, NULL, &replacement, 0);
    probe_motion_route *old = probe_motion_find(&routes, first);
    probe_motion_route *unrelated = probe_motion_find(&routes, second);
    assert(old && unrelated && probe_motion_arm(old, 2) && probe_motion_arm(unrelated, 2));
    assert(probe_motion_sample(&old->engine, 10, 3) && probe_motion_sample(&unrelated->engine, 10, 3));
    assert(!probe_motion_admit(&routes, old, &replacement, 0));
    assert(old->armed && old->engine.output.count == 4);
    replacement.encoder_a = 64;
    replacement.encoder_b = 128;
    assert(probe_motion_admit(&routes, old, &replacement, 3));
    probe_motion_stop(old);
    assert(!probe_transition_pop_due(&old->engine.output, 100, &transition));
    uint32_t new_handle = probe_motion_link(&routes, old, &replacement, 3);
    assert(new_handle && !probe_motion_find(&routes, first));
    assert(probe_motion_arm(probe_motion_find(&routes, new_handle), 2) && old->engine.phase == 2);
    assert(unrelated->armed && probe_transition_pop_due(&unrelated->engine.output, 15, &transition));
    assert(transition.mask == 48 && transition.levels == 16);
}