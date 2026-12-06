#include <assert.h>
#include <stddef.h>
#include "scheduler/motion_rp2350.h"
#include "resource/pio_dma.h"
#include "pico/time.h"

static sim_pio_registers registers;
static repeating_timer_t *timer;
static uint64_t now;
static uint32_t driven, levels, writes;
static unsigned pending, starts;

uint64_t time_us_64(void) { return now; }
uint32_t clock_get_hz(unsigned clock) { (void)clock; return 150000000; }
uint32_t gpio_get_all(void) { return levels; }
void gpio_set_dir_in_masked(uint32_t mask) { driven &= ~mask; }
void gpio_put_masked(uint32_t mask, uint32_t value) {
    assert((mask & driven) == mask);
    writes |= mask;
    levels = (levels & ~mask) | (value & mask);
}
bool board_data_inputs_valid(uint32_t mask) { return mask && !(mask & driven); }
bool board_data_prepare(uint32_t mask) { return board_data_inputs_valid(mask); }
bool board_data_drive(uint32_t mask, uint32_t value) {
    assert(!(driven & mask));
    levels = (levels & ~mask) | value;
    driven |= mask;
    return true;
}
bool board_data_release(uint32_t mask) { assert(!(driven & mask)); return true; }
bool probe_swd_master_locked_digital_inputs(probe_session *session, uint32_t mask, uint64_t time) {
    (void)session; (void)time;
    return mask != 0;
}
bool probe_watchdog_begin_drive(void) { return true; }
bool probe_watchdog_progress_drive(void) { return true; }
void probe_watchdog_end_drive(bool passive) { assert(passive && !driven); }

int pio_sm_init(PIO pio, uint sm, uint pc, const pio_sm_config *config) {
    assert(pio == &registers && !sm && pc == config->wrap_bottom);
    return 0;
}
void pio_sm_set_enabled(PIO pio, uint sm, bool enabled) {
    assert(pio == &registers && !sm);
    if (enabled) ++starts;
}
uint pio_sm_get_rx_fifo_level(PIO pio, uint sm) { assert(pio == &registers && !sm); return pending; }
uint32_t pio_sm_get(PIO pio, uint sm) { assert(pending == 1 && !sm); --pending; return pio->rxf[sm]; }
bool probe_pio_dma_claim(probe_resources *resources, probe_pio_dma *lease, uint8_t owner,
                        const pio_program_t *program, uint sm, uint dma, const probe_claim *extra, size_t count) {
    assert(sm == 1 && !dma && !extra && !count && program->instructions[0] == 0x4010);
    const probe_claim claim = {RES_PIO_SM, 0, true};
    if (!probe_claim_resources(resources, owner, &claim, 1)) return false;
    *lease = (probe_pio_dma){.pio = &registers, .owner = owner};
    return true;
}
void probe_pio_dma_release(probe_resources *resources, probe_pio_dma *lease) {
    assert(lease->pio == &registers);
    probe_release_resources(resources, lease->owner);
    *lease = (probe_pio_dma){0};
}
bool add_repeating_timer_us(int64_t interval, bool (*callback)(repeating_timer_t *), void *data, repeating_timer_t *value) {
    assert(interval < 0 && !data && !timer);
    timer = value;
    timer->callback = callback;
    return true;
}
bool cancel_repeating_timer(repeating_timer_t *value) { assert(timer == value); timer = NULL; return true; }

static void sample(uint32_t value) {
    now += 32;
    pending = 1;
    registers.fdebug = 0;
    registers.rxf[0] = value;
    assert(timer && timer->callback(timer) && !pending);
}

static probe_state state = {.motion_command = probe_motion_command, .motion_active = probe_motion_running};
static probe_reply reply;

static void request(uint16_t cmd, uint8_t *data, uint32_t size, uint16_t error) {
    probe_packet packet = {PROBE_VERSION, 0, cmd, 1, size, data};
    probe_dispatch(&state, &packet, &reply, now);
    assert((bool)(reply.packet.flags & PROBE_ERROR) == (bool)error);
    if (error) assert(probe_get16(reply.packet.payload) == error);
}

static uint32_t link_route(uint32_t prior, uint8_t a, uint8_t b, uint8_t ab, uint16_t error) {
    uint8_t data[25] = {0};
    probe_put32(data, prior);
    data[5] = 1;
    data[6] = a;
    data[7] = b;
    data[8] = ab;
    probe_put32(data + 17, 5);
    probe_put32(data + 21, 2);
    request(CMD_MOTION_LINK, data, sizeof data, error);
    return error ? 0 : probe_get32(reply.packet.payload);
}

static void handle_request(uint16_t cmd, uint32_t handle, uint16_t error) {
    uint8_t data[8];
    probe_put32(data, handle);
    probe_put32(data + 4, 10000);
    request(cmd, data, cmd == CMD_MOTION_ARM ? 8 : 4, error);
}

static uint32_t granted, swapped;
static bool rebind_during_callback;
static unsigned macro_events;

static uint32_t identity(void) { return 17; }

static bool macro_step(uint32_t image, int direction, uint32_t tick, int *command) {
    assert(image == identity() && tick && direction == 1);
    ++macro_events;
    if (rebind_during_callback) {
        swapped = link_route(granted, 6, 7, 0, 0);
        handle_request(CMD_MOTION_GRANT, swapped, 0);
        handle_request(CMD_MOTION_ARM, swapped, 0);
    }
    *command = -direction;
    return true;
}

int main(void) {
    assert(probe_authorize_swd(&state.session, 30000, now));
    uint32_t first = link_route(0, 2, 3, 0, 0);
    uint32_t other = link_route(0, 4, 5, 0, 0);
    handle_request(CMD_MOTION_ARM, first, 0);
    handle_request(CMD_MOTION_ARM, other, 0);
    sample(2);
    sample(3);
    handle_request(CMD_MOTION_READ, first, 0);
    assert(probe_get32(reply.packet.payload + 1) == 1 && !writes);
    link_route(first, 4, 5, 0, STATUS_CONFLICT);
    assert(driven == 0x3c);
    uint32_t replacement = link_route(first, 6, 7, 3, 0);
    assert(replacement != first && driven == 0x30 && !state.session.resources.driver[2]);
    handle_request(CMD_MOTION_ARM, first, STATUS_CONFLICT);
    handle_request(CMD_MOTION_ARM, replacement, 0);
    assert((levels & 0xc0) == 0xc0 && starts == 1);
    sample(2);
    sample(2);
    assert(!writes);
    sample(3);
    handle_request(CMD_MOTION_READ, replacement, 0);
    assert(probe_get32(reply.packet.payload + 1) == 1);
    handle_request(CMD_MOTION_UNLINK, replacement, 0);
    assert(driven == 0x30 && !state.session.resources.driver[6]);
    handle_request(CMD_MOTION_READ, replacement, STATUS_CONFLICT);
    for (unsigned index = 0; index < 20; ++index) sample(2);
    assert(writes == 0x30 && starts == 1);
    handle_request(CMD_MOTION_READ, other, 0);
    assert(reply.packet.payload[0] == 1 && probe_get32(reply.packet.payload + 1) == 2);
    handle_request(CMD_MOTION_STOP, other, 0);
    assert(!driven && !timer);
    handle_request(CMD_MOTION_UNLINK, other, 0);

    granted = link_route(0, 2, 3, 0, 0);
    handle_request(CMD_MOTION_GRANT, granted, STATUS_CONFLICT);
    probe_motion_set_macro(identity, macro_step);
    handle_request(CMD_MOTION_GRANT, granted, 0);
    handle_request(CMD_MOTION_ARM, granted, 0);
    writes = 0;
    sample(2);
    sample(3);
    probe_motion_service();
    for (unsigned index = 0; index < 5; ++index) sample(2);
    assert(macro_events == 1 && writes == 0xc && (levels & 0xc) == 0x8);
    for (unsigned index = 0; index < 8; ++index) sample(2);
    sample(3);
    writes = 0;
    rebind_during_callback = true;
    probe_motion_service();
    assert(macro_events == 2 && swapped != granted && driven == 0xc0);
    for (unsigned index = 0; index < 20; ++index) sample(2);
    assert(!writes && !(levels & 0xc0));
    handle_request(CMD_MOTION_GRANT, granted, STATUS_CONFLICT);
    handle_request(CMD_MOTION_UNLINK, swapped, 0);

    uint8_t pulse[17] = {0, 0, 0, 0, 6, 7, 3, 1, 8, 0, 0, 0, 3};
    request(CMD_MOTION_PWM_LINK, pulse, sizeof pulse, 0);
    uint32_t pwm = probe_get32(reply.packet.payload);
    handle_request(CMD_MOTION_ARM, pwm, 0);
    sample(0);
    assert((levels & 0xc0) == 0x40);
    uint8_t update[13] = {0};
    probe_put32(update, pwm);
    update[4] = 6;
    update[8] = 2;
    update[12] = 1;
    request(CMD_MOTION_PWM_UPDATE, update, sizeof update, 0);
    for (unsigned tick = 2; tick <= 9; ++tick) {
        sample(levels);
        uint32_t expected = tick <= 3 ? 0x40 : tick < 9 ? 0 : 0xc0;
        assert((levels & 0xc0) == expected);
    }
    probe_put32(pulse, pwm);
    pulse[7] = 0;
    request(CMD_MOTION_PWM_LINK, pulse, 8, 0);
    assert(!driven && !timer && !state.session.resources.driver[6]);
    uint32_t input = probe_get32(reply.packet.payload);
    handle_request(CMD_MOTION_ARM, pwm, STATUS_CONFLICT);
    handle_request(CMD_MOTION_ARM, input, 0);
    for (unsigned tick = 1; tick <= 7; ++tick) sample(tick >= 2 && tick <= 3 ? 0x40 : tick == 7 ? 0xc0 : 0);
    handle_request(CMD_MOTION_PWM_READ, input, 0);
    assert(reply.packet.size == 35 && (reply.data[1] & 0x4f) == 0x4f && probe_get32(reply.data + 19) == 5 &&
           probe_get32(reply.data + 23) == 2);
    handle_request(CMD_MOTION_UNLINK, input, 0);

    uint8_t bridge[65] = {0, 0, 0, 0, 5, 1, 32};
    for (unsigned index = 0; index < 5; ++index) {
        uint8_t *leg = bridge + 10 + index * 11;
        leg[0] = 2 * index;
        leg[1] = 2 * index + 1;
        leg[2] = 3;
        leg[5] = 8;
        leg[7] = 2;
        leg[9] = 4;
    }
    bridge[4] = 6;
    request(CMD_MOTION_BRIDGE_LINK, bridge, sizeof bridge, STATUS_INVALID);
    bridge[4] = 5;
    request(CMD_MOTION_BRIDGE_LINK, bridge, sizeof bridge, 0);
    uint32_t array = probe_get32(reply.packet.payload);
    const probe_claim occupied = {RES_GPIO, 9, true};
    assert(probe_claim_resources(&state.session.resources, 1, &occupied, 1));
    handle_request(CMD_MOTION_ARM, array, STATUS_CONFLICT);
    assert(!driven && !timer);
    probe_release_resources(&state.session.resources, 1);
    handle_request(CMD_MOTION_ARM, array, 0);
    assert(driven == 0x3ff && !(levels & driven));
    sample(0);
    sample(0);
    sample(0);
    assert((levels & driven) == 0x155);
    handle_request(CMD_MOTION_STOP, array, 0);
    assert(!driven && !timer);
    handle_request(CMD_MOTION_ARM, array, 0);
    sample(0);
    sample(0);
    sample(0);
    uint8_t captured[25] = {0, 0, 0, 0, 5};
    probe_put32(captured, array);
    for (unsigned index = 0; index < 5; ++index) {
        captured[10 + index * 3] = 2 * index;
        captured[11 + index * 3] = 2 * index + 1;
        captured[12 + index * 3] = 3;
    }
    request(CMD_MOTION_BRIDGE_LINK, captured, sizeof captured, 0);
    assert(!driven && !timer);
    uint32_t observe = probe_get32(reply.packet.payload);
    handle_request(CMD_MOTION_ARM, array, STATUS_CONFLICT);
    handle_request(CMD_MOTION_ARM, observe, 0);
    sample(0x2aa);
    sample(0x3ff);
    sample(0x155);
    sample(0x2aa);
    handle_request(CMD_MOTION_BRIDGE_READ, observe, 0);
    assert(reply.packet.size == 127 && probe_get16(reply.data + 15) == 0x3ff);
    for (unsigned index = 0; index < 5; ++index) {
        const uint8_t *leg = reply.data + 17 + index * 22;
        assert(probe_get32(leg + 2) == 1 && probe_get32(leg + 18) == 1);
    }
    handle_request(CMD_MOTION_UNLINK, observe, 0);
}