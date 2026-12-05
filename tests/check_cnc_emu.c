#include "cnc_plant.h"
#include "controller.h"
#include "cortex_emu.h"

#include <assert.h>
#include <stdio.h>

static const uint32_t bases[CNC_AXES] = {0x40000000u, 0x40000400u, 0x40000800u};

static void publish_levels(cortex_emu_t *emu, const cnc_plant *plant) {
    uint32_t levels = cnc_plant_levels(plant);
    cortex_emu_set_gpio_input(emu, 0, (levels & 3) | ((levels & 12) << 4));
    cortex_emu_set_gpio_input(emu, 1, (levels & 48) << 2);
}

static void replay(cortex_emu_t *emu, bool disturbed) {
    cnc_controller controller;
    cnc_controller_init(&controller);
    assert(cnc_controller_line(&controller, "G1 X0.12 F600") == CNC_LINE_OK);
    cnc_plant_config config[CNC_AXES] = {{.delay_ticks = 1, .acceleration = 256, .max_speed = 256,
        .edges_per_step = 1, .seed = 42, .start_tick = 10, .duration_ticks = 1, .miss_percent = 100}};
    config[1] = config[2] = config[0];
    if (disturbed) config[0].disturbance = CNC_MISSED_STEP;
    cnc_plant plant;
    assert(cnc_plant_init(&plant, config));
    for (unsigned axis = 0; axis < CNC_AXES; ++axis) cortex_emu_write32(emu, bases[axis] + 0x24, 0);
    publish_levels(emu, &plant);
    int32_t measured[CNC_AXES] = {0};
    unsigned correction = 0;
    for (unsigned tick = 0; tick < 250; ++tick) {
        cnc_action action = cnc_controller_tick(&controller, measured);
        if (action.correction & 1u) ++correction;
        for (unsigned axis = 0; axis < CNC_AXES; ++axis)
            if (action.step & (1u << axis))
                assert(cnc_plant_accept_step(&plant, axis, (action.forward & (1u << axis)) != 0));
        if (cnc_plant_tick(&plant)) publish_levels(emu, &plant);
        for (unsigned axis = 0; axis < CNC_AXES; ++axis) {
            measured[axis] = (int32_t)cortex_emu_read32(emu, bases[axis] + 0x24);
            assert(measured[axis] == plant.axes[axis].encoder);
        }
    }
    assert(controller.count == 0 && measured[0] == 12 && correction == (disturbed ? 1u : 0u));
    printf("Counter-level replay %s: X=%ld, corrections=%u\n", disturbed ? "missed-step" : "nominal",
           (long)measured[0], correction);
}

int main(void) {
    cortex_emu_t *emu = cortex_emu_create();
    if (!emu) { fputs("Cannot allocate Cortex-emu\n", stderr); return 2; }
    cortex_emu_configure(emu, CORTEX_EMU_CORE_M3, 0x08000000u, 65536, 0x20000000u, 20480, 8000000);
    if (cortex_emu_set_device(emu, CORTEX_EMU_DEVICE_STM32F103)) {
        fputs("Cannot select STM32F103\n", stderr);
        return 2;
    }
    cortex_emu_load_flash(emu, 0, 0x20005000u);
    cortex_emu_load_flash(emu, 4, 0x08000009u);
    cortex_emu_load_flash(emu, 8, 0xe7fee7feu);
    cortex_emu_reset(emu);
    cortex_emu_write32(emu, 0x40021018u, 0x0du);
    cortex_emu_write32(emu, 0x4002101cu, 7);
    for (unsigned axis = 0; axis < CNC_AXES; ++axis) {
        uint32_t base = bases[axis];
        cortex_emu_write32(emu, base + 0x18, 0x101);
        cortex_emu_write32(emu, base + 0x20, 0x11);
        cortex_emu_write32(emu, base + 0x08, 3);
        cortex_emu_write32(emu, base + 0x2c, 0xffff);
        cortex_emu_write32(emu, base + 0x14, 1);
        cortex_emu_write32(emu, base, 1);
    }
    cnc_plant plant;
    cnc_plant_config config[CNC_AXES];
    for (unsigned axis = 0; axis < CNC_AXES; ++axis) {
        config[axis] = (cnc_plant_config){.acceleration = 256, .max_speed = 256, .edges_per_step = 4};
    }
    if (!cnc_plant_init(&plant, config)) { fputs("Invalid plant configuration\n", stderr); return 2; }
    bool supported = true;
    uint32_t forward[CNC_AXES] = {0};
    for (unsigned pass = 0; pass < 2; ++pass) {
        for (unsigned axis = 0; axis < CNC_AXES; ++axis)
            if (!cnc_plant_accept_step(&plant, axis, pass == 0)) {
                fputs("Plant rejected step\n", stderr);
                return 2;
            }
        unsigned edges = 0;
        for (unsigned tick = 0; tick < 8 && edges < 4; ++tick) {
            unsigned changed = cnc_plant_tick(&plant);
            if (!changed) continue;
            if (changed != 7) {
                fprintf(stderr, "Plant changed mask %u at pass %u tick %u\n", changed, pass, tick);
                return 2;
            }
            ++edges;
            publish_levels(emu, &plant);
            for (unsigned sample = 0; sample < 8; ++sample) {
                if (!cortex_emu_step(emu) || cortex_emu_get_fault_count(emu)) {
                    fprintf(stderr, "Emulator stopped at pass %u tick %u instruction %u\n", pass, tick, sample);
                    return 2;
                }
            }
            unsigned expected = pass ? 4 - edges : edges;
            for (unsigned axis = 0; axis < CNC_AXES; ++axis)
                if (cortex_emu_read32(emu, bases[axis] + 0x24) != expected) supported = false;
        }
        if (edges != 4) { fputs("Plant did not complete a quadrature cycle\n", stderr); return 2; }
        for (unsigned axis = 0; axis < CNC_AXES; ++axis) {
            uint32_t count = cortex_emu_read32(emu, bases[axis] + 0x24);
            if (!pass) forward[axis] = count;
            else {
                printf("TIM%u encoder count: forward=%lu round-trip=%lu (expected 4, 0)\n",
                       axis + 2, (unsigned long)forward[axis], (unsigned long)count);
                if (forward[axis] != 4 || count) supported = false;
            }
        }
    }
    if (supported) {
        replay(emu, false);
        replay(emu, true);
    }
    cortex_emu_destroy(emu);
    if (!supported) puts("Cortex-emu encoder-mode replay unsupported by this build.");
    return supported ? 0 : 1;
}