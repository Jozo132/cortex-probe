#include "cnc_plant.h"
#include "controller.h"

#include <assert.h>
#include <stdio.h>
#include <string.h>

static void test_plant(void) {
    cnc_plant_config configs[CNC_AXES] = {
        {.delay_ticks = 2, .acceleration = 256, .max_speed = 256, .edges_per_step = 2},
        {.acceleration = 256, .max_speed = 256, .edges_per_step = 2,
         .disturbance = CNC_DROPOUT, .duration_ticks = 1},
        {.acceleration = 256, .max_speed = 256, .edges_per_step = 1,
         .disturbance = CNC_MISSED_STEP, .duration_ticks = 10, .miss_percent = 100, .seed = 42},
    };
    cnc_plant plant;
    assert(cnc_plant_init(&plant, configs));
    for (unsigned axis = 0; axis < CNC_AXES; ++axis) assert(cnc_plant_accept_step(&plant, axis, true));
    assert(cnc_plant_tick(&plant) == 0);
    assert(plant.axes[1].shaft == CNC_EDGE_UNIT && plant.axes[1].encoder == 0);
    assert(cnc_plant_tick(&plant) == 2 && cnc_plant_levels(&plant) == 4);
    assert(cnc_plant_tick(&plant) == 1 && cnc_plant_levels(&plant) == 5);
    assert(cnc_plant_tick(&plant) == 1 && cnc_plant_levels(&plant) == 7);
    assert(plant.axes[2].commanded == 1 && plant.axes[2].shaft == 0);
    assert(cnc_plant_accept_step(&plant, 0, false));
    assert(cnc_plant_tick(&plant) == 0);
    assert(cnc_plant_tick(&plant) == 0);
    assert(cnc_plant_tick(&plant) == 1 && cnc_plant_levels(&plant) == 5);
    assert(cnc_plant_tick(&plant) == 1 && cnc_plant_levels(&plant) == 4);
    assert(plant.axes[0].commanded == 0 && plant.axes[0].shaft == 0 && plant.axes[0].encoder == 0);
    for (unsigned index = 0; index < CNC_PLANT_QUEUE; ++index)
        assert(cnc_plant_accept_step(&plant, 0, true));
    assert(!cnc_plant_accept_step(&plant, 0, true));
    assert(plant.axes[0].overruns == 1);
}

static void test_dynamics(void) {
    cnc_plant_config configs[CNC_AXES] = {
        {.acceleration = 31, .max_speed = 131, .edges_per_step = 4},
        {.acceleration = 31, .max_speed = 131, .edges_per_step = 4,
         .disturbance = CNC_LOAD, .duration_ticks = 8},
        {.acceleration = 31, .max_speed = 131, .edges_per_step = 4,
         .disturbance = CNC_STALL, .duration_ticks = 8},
    };
    cnc_plant plant;
    assert(cnc_plant_init(&plant, configs));
    for (unsigned axis = 0; axis < CNC_AXES; ++axis) assert(cnc_plant_accept_step(&plant, axis, true));
    for (unsigned tick = 0; tick < 100; ++tick) {
        int32_t previous[CNC_AXES];
        for (unsigned axis = 0; axis < CNC_AXES; ++axis) previous[axis] = plant.axes[axis].velocity;
        cnc_plant_tick(&plant);
        for (unsigned axis = 0; axis < CNC_AXES; ++axis) {
            int32_t limit = axis == 1 && tick < 8 ? 8 : 31;
            int32_t delta = plant.axes[axis].velocity - previous[axis];
            assert(delta >= -limit && delta <= limit);
            assert(plant.axes[axis].shaft <= 4 * CNC_EDGE_UNIT || (axis == 1 && tick < 8));
        }
        if (tick < 8) assert(plant.axes[1].shaft < plant.axes[0].shaft && plant.axes[2].shaft == 0);
    }
    for (unsigned axis = 0; axis < CNC_AXES; ++axis)
        assert(plant.axes[axis].velocity == 0 && plant.axes[axis].encoder == 4);
}

static void run_motion(bool disturbed, bool coordinated) {
    cnc_controller controller;
    cnc_controller_init(&controller);
    assert(cnc_controller_line(&controller, "G1 X0.12 F600 X0.13") == CNC_LINE_INVALID);
    assert(controller.count == 0);
    assert(cnc_controller_line(&controller, coordinated ? "g1 x0.12 y-0.08 z0.03 f600" : "G1 X0.12 F600") == CNC_LINE_OK);
    if (coordinated) {
        assert(cnc_controller_line(&controller, "G0 X0.11 Y-0.07") == CNC_LINE_OK);
        assert(cnc_controller_line(&controller, "G1 X0.12 Y-0.08") == CNC_LINE_OK);
    }
    cnc_plant_config config[CNC_AXES] = {
        {.delay_ticks = 1, .acceleration = 256, .max_speed = 256, .edges_per_step = 1,
         .seed = 42, .start_tick = 10, .duration_ticks = 1, .miss_percent = 100},
    };
    config[1] = config[2] = config[0];
    if (disturbed) config[0].disturbance = CNC_MISSED_STEP;
    cnc_plant plant;
    assert(cnc_plant_init(&plant, config));
    int32_t measured[CNC_AXES] = {0};
    unsigned corrections = 0;
    for (unsigned tick = 0; tick < 250; ++tick) {
        cnc_action action = cnc_controller_tick(&controller, measured);
        if (action.correction & 1) ++corrections;
        for (unsigned axis = 0; axis < CNC_AXES; ++axis)
            if (action.step & (1u << axis))
                assert(cnc_plant_accept_step(&plant, axis, (action.forward & (1u << axis)) != 0));
        cnc_plant_tick(&plant);
        for (unsigned axis = 0; axis < CNC_AXES; ++axis) measured[axis] = (int32_t)plant.axes[axis].encoder;
    }
    assert(controller.count == 0 && measured[0] == 12);
    assert(measured[1] == (coordinated ? -8 : 0) && measured[2] == (coordinated ? 3 : 0));
    assert(corrections == (disturbed ? 1u : 0u));
    assert(plant.axes[0].commanded == (disturbed ? 13 : 12));
}

static void stress_queue(void) {
    static const char *program[] = {
        "G1 X0.12 Y-0.08 Z0.03 F1200", "G1 X0.09 Y-0.07 Z0.01",
        "G1 X0.10 Y-0.05 Z0.02", "G1 X0 Y0 Z0"
    };
    cnc_controller controller;
    cnc_controller_init(&controller);
    cnc_plant_config config[CNC_AXES] = {{.acceleration = 256, .max_speed = 256, .edges_per_step = 1}};
    config[1] = config[2] = config[0];
    cnc_plant plant;
    assert(cnc_plant_init(&plant, config));
    unsigned lines = 0, pulses[CNC_AXES] = {0};
    int32_t measured[CNC_AXES] = {0};
    enum { LINES = 400 };
    for (unsigned tick = 0; tick < 22000; ++tick) {
        if (lines < LINES && controller.count < CNC_SEGMENTS) {
            assert(cnc_controller_line(&controller, program[lines % 4]) == CNC_LINE_OK);
            ++lines;
        }
        if (lines >= CNC_SEGMENTS && lines < LINES) assert(controller.count >= CNC_SEGMENTS - 1);
        cnc_action action = cnc_controller_tick(&controller, measured);
        assert(!action.correction);
        for (unsigned axis = 0; axis < CNC_AXES; ++axis)
            if (action.step & (1u << axis)) {
                assert(cnc_plant_accept_step(&plant, axis, (action.forward & (1u << axis)) != 0));
                ++pulses[axis];
            }
        cnc_plant_tick(&plant);
        for (unsigned axis = 0; axis < CNC_AXES; ++axis) measured[axis] = (int32_t)plant.axes[axis].encoder;
    }
    assert(lines == LINES && controller.count == 0 && controller.queue_overruns == 0);
    for (unsigned axis = 0; axis < CNC_AXES; ++axis) {
        assert(measured[axis] == 0 && plant.axes[axis].overruns == 0);
        assert(pulses[axis] == (axis == 0 ? 2600u : axis == 1 ? 1600u : 800u));
    }
    printf("Native queue stress: %u lines, STEP counts %u/%u/%u, no overruns, final 0/0/0\n",
           lines, pulses[0], pulses[1], pulses[2]);
}

int main(int argc, char **argv) {
    if (argc == 2 && strcmp(argv[1], "stress") == 0) {
        stress_queue();
        return 0;
    }
    if (argc != 1) return 2;
    test_plant();
    test_dynamics();
    run_motion(false, false);
    run_motion(true, false);
    run_motion(false, true);
    puts("Native smoke: nominal X=12, disturbed X=12 with one correction; coordinated XYZ=12/-8/3");
    return 0;
}