#include "scheduler/motion_session.h"
#include "scheduler/motion_routes.h"
#include <assert.h>
#include <stddef.h>
#include <stdlib.h>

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