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

typedef struct { unsigned port, pin; } encoder_pin;

static void set_pin(cortex_emu_t *emu, encoder_pin pin, bool high) {
    uint32_t mask = 1u << pin.pin;
    uint32_t value = cortex_emu_get_gpio_input(emu, pin.port);
    cortex_emu_set_gpio_input(emu, pin.port, high ? value | mask : value & ~mask);
}

static void encoder_setup(cortex_emu_t *emu, uint32_t base, unsigned mode, unsigned input,
                          unsigned polarity, unsigned control, unsigned period, unsigned prescale) {
    cortex_emu_write32(emu, base, 0);
    cortex_emu_write32(emu, base + 0x08, mode);
    cortex_emu_write32(emu, base + 0x18, input);
    cortex_emu_write32(emu, base + 0x20, 0x11u | ((polarity & 1u) << 1) | ((polarity & 2u) << 4));
    cortex_emu_write32(emu, base + 0x28, prescale);
    cortex_emu_write32(emu, base + 0x2c, period);
    cortex_emu_write32(emu, base + 0x14, 1);
    cortex_emu_write32(emu, base + 0x24, 0);
    cortex_emu_write32(emu, base + 0x10, 0);
    cortex_emu_write32(emu, base, control | 1u);
}

static void check_routes_and_modes(cortex_emu_t *emu) {
    static const struct { uint32_t base, remap; encoder_pin pins[2]; } routes[] = {
        {0x40012c00u, 0, {{0, 8}, {0, 9}}}, {0x40012c00u, 1u << 6, {{0, 8}, {0, 9}}},
        {0x40012c00u, 3u << 6, {{5, 9}, {5, 11}}},
        {0x40000000u, 0, {{0, 0}, {0, 1}}}, {0x40000000u, 1u << 8, {{0, 15}, {1, 3}}},
        {0x40000000u, 2u << 8, {{0, 0}, {0, 1}}}, {0x40000000u, 3u << 8, {{0, 15}, {1, 3}}},
        {0x40000400u, 0, {{0, 6}, {0, 7}}}, {0x40000400u, 2u << 10, {{1, 4}, {1, 5}}},
        {0x40000400u, 3u << 10, {{2, 6}, {2, 7}}},
        {0x40000800u, 0, {{1, 6}, {1, 7}}}, {0x40000800u, 1u << 12, {{4, 12}, {4, 13}}},
    };
    static const unsigned sequence[] = {1, 3, 2, 0, 2, 3, 1, 0};
    cortex_emu_write32(emu, 0x40021018u, 0x87du);
    for (unsigned route = 0; route < sizeof routes / sizeof routes[0]; ++route) {
        uint32_t base = routes[route].base;
        cortex_emu_write32(emu, 0x40010004u, routes[route].remap);
        set_pin(emu, routes[route].pins[0], false);
        set_pin(emu, routes[route].pins[1], false);
        for (unsigned mode = 1; mode <= 3; ++mode)
            for (unsigned swap = 0; swap < 2; ++swap)
                for (unsigned polarity = 0; polarity < 4; ++polarity) {
                    encoder_setup(emu, base, mode, swap ? 0x202 : 0x101, polarity, 0, 15, 0);
                    int count = 0;
                    unsigned previous = 0;
                    for (unsigned edge = 0; edge < sizeof sequence / sizeof sequence[0]; ++edge) {
                        unsigned changed = previous ^ sequence[edge];
                        unsigned physical = changed == 1 ? 0 : 1;
                        int sign = ((polarity == 1 || polarity == 2) ^ (edge >= 4)) ? -1 : 1;
                        set_pin(emu, routes[route].pins[physical], (sequence[edge] & changed) != 0);
                        if (mode == 3 || mode == 2 - physical) count += sign;
                        uint32_t actual = cortex_emu_read32(emu, base + 0x24);
                        unsigned expected = (unsigned)count & 15u;
                        if (actual != expected)
                            fprintf(stderr, "Encoder route %u mode %u swap %u polarity %u edge %u: %u != %u\n",
                                    route, mode, swap, polarity, edge, actual, expected);
                        assert(actual == expected);
                        assert(!!(cortex_emu_read32(emu, base) & 0x10u) == (sign < 0));
                        if (edge == 0 && !polarity) {
                            unsigned capture = swap ? 2 : 1;
                            assert((cortex_emu_read32(emu, base + 0x10) & 6u) == (1u << capture));
                            assert(cortex_emu_read32(emu, base + 0x30 + 4 * capture) == expected);
                        }
                        previous = sequence[edge];
                    }
                }
        cortex_emu_write32(emu, base, 0);
    }
}

static unsigned advance_cycles(cortex_emu_t *emu, unsigned cycles) {
    unsigned elapsed = 0;
    while (elapsed < cycles) {
        unsigned cost = cortex_emu_step(emu);
        assert(cost && !cortex_emu_get_fault_count(emu));
        elapsed += cost;
    }
    return elapsed;
}

static void check_filters_and_reload(cortex_emu_t *emu) {
    static const unsigned cycles[] = {0, 2, 4, 8, 12, 16, 24, 32, 48, 64, 80, 96, 128, 160, 192, 256};
    uint32_t base = bases[0];
    encoder_pin input = {0, 0}, other = {0, 1};
    cortex_emu_write32(emu, 0x40010004u, 0);
    for (unsigned filter = 1; filter <= 15; ++filter) {
        set_pin(emu, input, false);
        encoder_setup(emu, base, 3, 0x101u | (filter << 4), 0, 0, 15, 0);
        set_pin(emu, input, true);
        if (cycles[filter] > 3) {
            advance_cycles(emu, 1u + ((cycles[filter] - 4u) / 2u));
            assert(cortex_emu_read32(emu, base + 0x24) == 0);
        }
        set_pin(emu, input, false);
        advance_cycles(emu, cycles[filter]);
        assert(cortex_emu_read32(emu, base + 0x24) == 0);
        set_pin(emu, input, true);
        advance_cycles(emu, cycles[filter]);
        assert(cortex_emu_read32(emu, base + 0x24) == 1);
        cortex_emu_write32(emu, base, 0);
    }
    set_pin(emu, input, false);
    encoder_setup(emu, base, 3, 0x101, 0, 0x80, 1, 1);
    set_pin(emu, input, true);
    assert(cortex_emu_read32(emu, base + 0x24) == 0);
    set_pin(emu, other, true);
    assert(cortex_emu_read32(emu, base + 0x24) == 1);
    cortex_emu_write32(emu, base + 0x2c, 7);
    set_pin(emu, input, false);
    set_pin(emu, other, false);
    assert(cortex_emu_read32(emu, base + 0x24) == 0);
    assert(cortex_emu_read32(emu, base + 0x10) & 1u);
    set_pin(emu, other, true);
    set_pin(emu, input, true);
    assert(cortex_emu_read32(emu, base + 0x24) == 7);
}

static void check_encoder_controls(cortex_emu_t *emu) {
    const uint32_t tim2 = 0x40000000u, tim1 = 0x40012c00u;
    const encoder_pin first = {0, 0}, second = {0, 1}, third = {0, 2};
    cortex_emu_write32(emu, tim2, 0);
    set_pin(emu, first, false);
    set_pin(emu, second, false);
    cortex_emu_write32(emu, 0x40021004u, (5u << 8));
    encoder_setup(emu, tim2, 3, 0x141, 0, 0x200, 15, 0);
    set_pin(emu, first, true);
    advance_cycles(emu, 56);
    assert(cortex_emu_read32(emu, tim2 + 0x24) == 0);
    advance_cycles(emu, 40);
    assert(cortex_emu_read32(emu, tim2 + 0x24) == 1);
    cortex_emu_write32(emu, 0x40021004u, 0);
    cortex_emu_write32(emu, tim2, 0);
    set_pin(emu, first, false);
    cortex_emu_write32(emu, tim2 + 4, 0x80);
    encoder_setup(emu, tim2, 3, 0x101, 0, 0, 15, 0);
    set_pin(emu, third, true);
    assert(cortex_emu_read32(emu, tim2 + 0x24) == 1);
    assert(cortex_emu_read32(emu, tim2 + 0x34) == 1);
    cortex_emu_write32(emu, 0x4002101cu, 6);
    set_pin(emu, third, false);
    assert(cortex_emu_read32(emu, tim2 + 0x24) == 1);
    cortex_emu_write32(emu, 0x4002101cu, 7);
    set_pin(emu, third, true);
    assert(cortex_emu_read32(emu, tim2 + 0x24) == 2);
    cortex_emu_write32(emu, 0x40021010u, 1);
    cortex_emu_write32(emu, 0x40021010u, 0);
    assert(cortex_emu_read32(emu, tim2 + 0x24) == 0);
    assert(cortex_emu_read32(emu, tim2 + 0x2c) == 0xffffu);
    set_pin(emu, first, false);
    set_pin(emu, second, false);
    cortex_emu_write32(emu, tim2 + 0x28, 1);
    cortex_emu_write32(emu, tim2 + 0x14, 1);
    cortex_emu_write32(emu, tim2 + 0x18, 0x101);
    cortex_emu_write32(emu, tim2 + 0x08, 3);
    cortex_emu_write32(emu, tim2, 1);
    set_pin(emu, first, true);
    assert(cortex_emu_read32(emu, tim2 + 0x24) == 0);
    set_pin(emu, second, true);
    assert(cortex_emu_read32(emu, tim2 + 0x24) == 1);

    const encoder_pin tim1_first = {0, 8}, tim1_second = {0, 9};
    cortex_emu_write32(emu, tim1 + 0x30, 1);
    encoder_setup(emu, tim1, 3, 0x101, 0, 8, 1, 0);
    set_pin(emu, tim1_first, true);
    set_pin(emu, tim1_second, true);
    assert(!(cortex_emu_read32(emu, tim1 + 0x10) & 1u));
    assert(cortex_emu_read32(emu, tim1) & 1u);
    set_pin(emu, tim1_first, false);
    set_pin(emu, tim1_second, false);
    assert(cortex_emu_read32(emu, tim1 + 0x10) & 1u);
    assert(!(cortex_emu_read32(emu, tim1) & 1u));
    set_pin(emu, tim1_first, true);
    assert(cortex_emu_read32(emu, tim1 + 0x24) == 0);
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
    if (supported) {
        check_routes_and_modes(emu);
        check_filters_and_reload(emu);
        check_encoder_controls(emu);
    }
    cortex_emu_destroy(emu);
    if (!supported) puts("Cortex-emu encoder-mode replay unsupported by this build.");
    return supported ? 0 : 1;
}