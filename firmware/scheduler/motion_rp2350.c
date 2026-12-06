#include "scheduler/motion_rp2350.h"
#include "scheduler/motion_routes.h"
#include "board/onboard.h"
#include "resource/pio_dma.h"
#include "safety/progress_watchdog.h"
#include "swd/master.h"
#include "hardware/clocks.h"
#include "hardware/gpio.h"
#include "hardware/sync.h"
#include "pico/time.h"
#include "motion_sample.pio.h"

enum { OWNER_BASE = 9, SAMPLER_OWNER = 11, SAMPLE_US = 32, POLL_US = 12, MAX_DURATION_US = 2000000 };
enum { MOTION_IDLE, MOTION_RUNNING, MOTION_STOPPED, MOTION_EXPIRED, MOTION_OVERRUN, MOTION_RELEASE_FAULT, MOTION_MACRO_FAULT };
enum { ROUTE_STEP, ROUTE_PWM, ROUTE_BRIDGE };
static probe_motion_routes routes;
static struct {
    probe_session *session;
    uint64_t deadline;
    uint32_t capture_overruns;
    uint32_t grant, event_tick, arms;
    int event_direction;
    uint8_t status, kind;
    bool primed;
    union {
        probe_pwm_session pulse;
        probe_bridge_session bridge;
    } logic;
} slots[PROBE_MOTION_ROUTES];
static probe_pio_dma sampler;
static uint32_t sample_tick;
static repeating_timer_t timer;
static bool timer_active, watchdog;
static uint32_t (*macro_identity)(void);
static bool (*macro_invoke)(uint32_t, int, uint32_t, int *);

void probe_motion_set_macro(uint32_t (*identity)(void), bool (*invoke)(uint32_t, int, uint32_t, int *)) {
    macro_identity = identity;
    macro_invoke = invoke;
}

static uint32_t outputs(unsigned index) {
    return routes.route[index].outputs;
}

static void cut(unsigned index, uint8_t reason) {
    if (outputs(index)) gpio_set_dir_in_masked(outputs(index));
    probe_motion_stop(&routes.route[index]);
    if (slots[index].kind == ROUTE_PWM) slots[index].logic.pulse.output.count = 0;
    if (slots[index].kind == ROUTE_BRIDGE) slots[index].logic.bridge.scheduled = false;
    slots[index].event_direction = 0;
    slots[index].status = reason;
}

static bool poll_timer(repeating_timer_t *unused) {
    (void)unused;
    uint64_t now = time_us_64();
    uint32_t mask = 0, levels = 0;
    PIO pio = sampler.pio;
    unsigned sm = sampler.sms[0];
    unsigned waiting = pio_sm_get_rx_fifo_level(pio, sm);
    bool overrun = waiting > 1 || (pio->fdebug & (UINT32_C(1) << (PIO_FDEBUG_RXSTALL_LSB + sm)));
    uint32_t sample = 0;
    if (waiting == 1 && !overrun) {
        sample = pio_sm_get(pio, sm);
        ++sample_tick;
    }
    for (unsigned index = 0; index < PROBE_MOTION_ROUTES; ++index) {
        probe_motion_route *route = &routes.route[index];
        if (!route->armed) continue;
        probe_session *session = slots[index].session;
        if (now >= slots[index].deadline || session->stopped || session->dap_owned ||
            session->mode != PROBE_COOPERATIVE) {
            cut(index, MOTION_EXPIRED);
            continue;
        }
        if (overrun) {
            ++slots[index].capture_overruns;
            ++route->engine.result.overruns;
            cut(index, MOTION_OVERRUN);
            continue;
        }
        if (!waiting) continue;
        if (slots[index].kind == ROUTE_BRIDGE) {
            probe_bridge_session *bridge = &slots[index].logic.bridge;
            probe_bridge_capture(bridge, sample_tick, sample);
            probe_pin_transition edge;
            if (!probe_bridge_schedule(bridge, sample_tick, &edge)) { cut(index, MOTION_OVERRUN); continue; }
            mask |= edge.mask;
            levels |= edge.levels;
            continue;
        }
        if (slots[index].kind == ROUTE_PWM) {
            probe_pwm_session *pulse = &slots[index].logic.pulse;
            probe_pwm_capture(pulse, sample_tick, sample);
            if (!probe_pwm_schedule(pulse, sample_tick)) { cut(index, MOTION_OVERRUN); continue; }
            probe_pin_transition edge;
            if (probe_transition_pop_due(&pulse->output, sample_tick, &edge)) {
                mask |= edge.mask;
                levels |= edge.levels;
            }
            continue;
        }
        if (!slots[index].primed) {
            slots[index].primed = true;
            route->engine.levels = sample & (route->config.step | route->config.direction);
            continue;
        }
        int direction;
        if (!probe_motion_decode(&route->engine, sample_tick, sample, &direction)) {
            cut(index, MOTION_OVERRUN);
            continue;
        }
        if (direction && slots[index].grant) {
            if (slots[index].event_direction) {
                cut(index, MOTION_MACRO_FAULT);
                continue;
            }
            slots[index].event_tick = sample_tick;
            slots[index].event_direction = direction;
        } else if (direction && !probe_motion_generate(&route->engine, sample_tick, direction)) {
            cut(index, MOTION_OVERRUN);
            continue;
        }
        probe_pin_transition edge;
        if (probe_transition_pop_due(&route->engine.output, sample_tick, &edge)) {
            mask |= edge.mask;
            levels |= edge.levels;
        }
    }
    if (mask) gpio_put_masked(mask, levels);
    return true;
}

bool probe_motion_running(void) {
    return slots[0].session || slots[1].session;
}

static bool release(unsigned index, uint8_t reason) {
    if (!slots[index].session) return true;
    uint32_t irq = save_and_disable_interrupts();
    if (routes.route[index].armed) cut(index, reason);
    restore_interrupts(irq);
    if (outputs(index) && !board_data_release(outputs(index))) {
        slots[index].status = MOTION_RELEASE_FAULT;
        return false;
    }
    probe_resources *resources = &slots[index].session->resources;
    probe_release_resources(resources, OWNER_BASE + index);
    slots[index].session = NULL;
    if (!probe_motion_running()) {
        if (timer_active) cancel_repeating_timer(&timer);
        timer_active = false;
        probe_pio_dma_release(resources, &sampler);
    }
    if (watchdog) {
        for (unsigned other = 0; other < PROBE_MOTION_ROUTES; ++other)
            if (slots[other].session && outputs(other)) return true;
        probe_watchdog_end_drive(true);
        watchdog = false;
    }
    return true;
}

void probe_motion_cancel(void) {
    for (unsigned index = 0; index < PROBE_MOTION_ROUTES; ++index) {
        if (release(index, MOTION_STOPPED)) routes.route[index].handle = 0;
    }
}

void probe_motion_service(void) {
    for (unsigned index = 0; index < PROBE_MOTION_ROUTES; ++index) {
        probe_motion_route *route = &routes.route[index];
        if (!route->armed) { release(index, MOTION_STOPPED); continue; }
        if (slots[index].kind != ROUTE_STEP) continue;
        uint32_t irq = save_and_disable_interrupts();
        uint32_t grant = slots[index].grant, handle = route->handle, arms = slots[index].arms;
        uint32_t tick = slots[index].event_tick;
        int direction = slots[index].event_direction;
        slots[index].event_direction = 0;
        restore_interrupts(irq);
        if (!direction) continue;
        int command = 0;
        bool accepted = macro_invoke && macro_invoke(grant, direction, tick, &command);
        irq = save_and_disable_interrupts();
        if (route->armed && route->handle == handle && slots[index].grant == grant && slots[index].arms == arms) {
            if (!accepted || command < -1 || command > 1 ||
                (command && (uint64_t)sample_tick >= (uint64_t)tick + route->config.response_ticks))
                cut(index, MOTION_MACRO_FAULT);
            else if (command && !probe_motion_generate(&route->engine, tick, command)) cut(index, MOTION_OVERRUN);
        }
        restore_interrupts(irq);
    }
    if (watchdog && !probe_watchdog_progress_drive()) probe_motion_cancel();
}

static bool prepare_sampler(probe_resources *resources, uint32_t divisor) {
    if (!probe_pio_dma_claim(resources, &sampler, SAMPLER_OWNER, &probe_motion_sample_pins_program, 1, 0, NULL, 0))
        return false;
    unsigned sm = sampler.sms[0];
    PIO pio = sampler.pio;
    pio_sm_config config = probe_motion_sample_pins_program_get_default_config(sampler.offset);
    sm_config_set_in_pins(&config, 0);
    sm_config_set_in_shift(&config, false, true, 16);
    sm_config_set_clkdiv_int_frac8(&config, divisor / 256, divisor % 256);
    if (pio_sm_init(pio, sm, sampler.offset, &config)) {
        probe_pio_dma_release(resources, &sampler);
        return false;
    }
    sample_tick = 0;
    pio->fdebug = UINT32_C(1) << (PIO_FDEBUG_RXSTALL_LSB + sm);
    return true;
}

static uint16_t arm(unsigned index, probe_session *session, uint32_t duration, uint64_t now) {
    probe_motion_route *route = &routes.route[index];
    uint32_t out = outputs(index), inputs = route->inputs;
    uint64_t deadline = now + duration;
    if (!duration || duration > MAX_DURATION_US || slots[index].session) return STATUS_INVALID;
    if (slots[index].arms == UINT32_MAX || (slots[index].grant && (!macro_identity || slots[index].grant != macro_identity())))
        return STATUS_CONFLICT;
    uint64_t divisor = ((uint64_t)clock_get_hz(clk_sys) * SAMPLE_US * 256u) / 1000000u;
    if (divisor < 256 || divisor > 0xffffffu || deadline > session->deadline_us ||
        !board_data_inputs_valid(out | inputs) || (out && !probe_swd_master_locked_digital_inputs(session, out, now)))
        return STATUS_DENIED;
    probe_claim claims[16];
    unsigned count = 0;
    for (unsigned pin = 0; pin < 16; ++pin) {
        uint32_t bit = UINT32_C(1) << pin;
        if ((out | inputs) & bit) claims[count++] = (probe_claim){RES_GPIO, pin, (out & bit) != 0};
    }
    if (!probe_claim_resources(&session->resources, OWNER_BASE + index, claims, count)) return STATUS_CONFLICT;
    bool start_sampler = !sampler.pio;
    if (start_sampler && !prepare_sampler(&session->resources, (uint32_t)divisor)) {
        probe_release_resources(&session->resources, OWNER_BASE + index);
        return STATUS_CONFLICT;
    }
    slots[index].session = session;
    slots[index].deadline = deadline;
    slots[index].capture_overruns = 0;
    slots[index].primed = false;
    if (!timer_active) timer_active = add_repeating_timer_us(-POLL_US, poll_timer, NULL, &timer);
    if (timer_active && out && !watchdog) watchdog = probe_watchdog_begin_drive();
    uint32_t initial = (route->initial_ab & 1 ? route->config.encoder_a : 0) |
                       (route->initial_ab & 2 ? route->config.encoder_b : 0);
    if (slots[index].kind == ROUTE_PWM) initial = out & ~slots[index].logic.pulse.pins.active_high;
    if (slots[index].kind == ROUTE_BRIDGE) initial = slots[index].logic.bridge.inactive;
    if (!timer_active || time_us_64() >= deadline || (out && (!watchdog || !board_data_prepare(out) || !board_data_drive(out, initial)))) {
        release(index, MOTION_STOPPED);
        return STATUS_CONFLICT;
    }
    uint32_t irq = save_and_disable_interrupts();
    if (slots[index].kind == ROUTE_BRIDGE) {
        probe_bridge_session *bridge = &slots[index].logic.bridge;
        probe_bridge_leg legs[PROBE_BRIDGE_LEGS];
        for (unsigned leg = 0; leg < bridge->count; ++leg) legs[leg] = bridge->legs[leg];
        probe_bridge_init(bridge, legs, bridge->count, bridge->period);
        route->armed = true;
    } else if (slots[index].kind == ROUTE_PWM) {
        probe_pwm_session *pulse = &slots[index].logic.pulse;
        probe_pwm_parameters parameters = pulse->next;
        probe_pwm_init(pulse, pulse->pins, pulse->generating ? &parameters : NULL);
        route->armed = true;
    } else probe_motion_arm(route, gpio_get_all());
    ++slots[index].arms;
    slots[index].status = MOTION_RUNNING;
    if (start_sampler) pio_sm_set_enabled(sampler.pio, sampler.sms[0], true);
    restore_interrupts(irq);
    return 0;
}

static uint16_t replace_route(probe_session *session, probe_motion_route *route, unsigned index,
                              uint32_t inputs, uint32_t out, uint64_t now) {
    for (unsigned pin = 0; pin < 16; ++pin) if (out & (UINT32_C(1) << pin)) {
        unsigned owner = session->resources.driver[pin];
        if (owner && (!route || owner != OWNER_BASE + index)) return STATUS_CONFLICT;
    }
    if (route && slots[index].session) {
        uint32_t new_pins = (inputs | out) & ~outputs(index);
        if ((new_pins && !board_data_inputs_valid(new_pins)) ||
            (out && !probe_swd_master_locked_digital_inputs(session, out, now))) return STATUS_DENIED;
    }
    return route && !release(index, MOTION_STOPPED) ? STATUS_CONFLICT : 0;
}

static void linked_reply(probe_motion_route *route, uint8_t *reply, uint32_t *size) {
    unsigned index = (unsigned)(route - routes.route);
    slots[index].status = MOTION_IDLE;
    slots[index].capture_overruns = 0;
    slots[index].grant = 0;
    slots[index].arms = 0;
    probe_put32(reply, route->handle);
    probe_put32(reply + 4, SAMPLE_US);
    *size = 8;
}

uint16_t probe_motion_command(probe_session *session, const probe_packet *request, uint8_t *reply,
                              uint32_t *size, uint64_t now) {
    if (session->mode != PROBE_COOPERATIVE || session->stopped || session->dap_owned ||
        probe_deadline_reached(session, now)) return STATUS_DENIED;
    if (request->size < 4) return STATUS_INVALID;
    const uint8_t *data = request->payload;
    uint32_t handle = probe_get32(data);
    probe_motion_route *route = probe_motion_find(&routes, handle);
    if ((!route && handle) || (!handle && request->command != CMD_MOTION_LINK && request->command != CMD_MOTION_PWM_LINK &&
        request->command != CMD_MOTION_BRIDGE_LINK))
        return STATUS_CONFLICT;
    unsigned index = route ? (unsigned)(route - routes.route) : 0;
    switch (request->command) {
        case CMD_MOTION_LINK: {
            if (request->size != 25) return STATUS_INVALID;
            for (unsigned pin = 4; pin < 8; ++pin) if (data[pin] >= 16) return STATUS_INVALID;
            probe_motion_config config = {UINT32_C(1) << data[4], UINT32_C(1) << data[5],
                UINT32_C(1) << data[6], UINT32_C(1) << data[7], probe_get32(data + 9), probe_get32(data + 13),
                probe_get32(data + 17), probe_get32(data + 21)};
            if (!probe_motion_admit(&routes, route, &config, data[8])) return STATUS_CONFLICT;
            uint16_t status = replace_route(session, route, index, config.step | config.direction,
                                            config.encoder_a | config.encoder_b, now);
            if (status) return status;
            uint32_t linked = probe_motion_link(&routes, route, &config, data[8]);
            if (!linked) return STATUS_CONFLICT;
            probe_motion_route *created = probe_motion_find(&routes, linked);
            slots[created - routes.route].kind = ROUTE_STEP;
            linked_reply(created, reply, size);
            return 0;
        }
        case CMD_MOTION_PWM_LINK: {
            if ((request->size != 8 && request->size != 17) || data[4] >= 16 || data[5] >= 16 ||
                data[6] > 3 || data[7] > 1 || (data[7] != (request->size == 17))) return STATUS_INVALID;
            probe_pwm_pins pins = {UINT32_C(1) << data[4], UINT32_C(1) << data[5], 0};
            pins.active_high = (data[6] & 1 ? pins.pwm : 0) | (data[6] & 2 ? pins.direction : 0);
            probe_pwm_parameters parameters = {0};
            if (data[7]) {
                if (data[16] > 1) return STATUS_INVALID;
                parameters = (probe_pwm_parameters){probe_get32(data + 8), probe_get32(data + 12), data[16] != 0};
            }
            probe_pwm_session pulse;
            if (!probe_pwm_init(&pulse, pins, data[7] ? &parameters : NULL)) return STATUS_INVALID;
            uint32_t mask = pins.pwm | pins.direction, inputs = data[7] ? 0 : mask, out = data[7] ? mask : 0;
            if (!probe_motion_admit_pins(&routes, route, inputs, out)) return STATUS_CONFLICT;
            uint16_t status = replace_route(session, route, index, inputs, out, now);
            if (status) return status;
            route = probe_motion_allocate(&routes, route, inputs, out);
            if (!route) return STATUS_CONFLICT;
            slots[route - routes.route].kind = ROUTE_PWM;
            slots[route - routes.route].logic.pulse = pulse;
            linked_reply(route, reply, size);
            return 0;
        }
        case CMD_MOTION_PWM_UPDATE: {
            if (request->size != 13 || slots[index].kind != ROUTE_PWM || data[12] > 1) return STATUS_INVALID;
            uint32_t irq = save_and_disable_interrupts();
            bool updated = probe_pwm_update(&slots[index].logic.pulse,
                (probe_pwm_parameters){probe_get32(data + 4), probe_get32(data + 8), data[12] != 0});
            restore_interrupts(irq);
            return updated ? 0 : STATUS_INVALID;
        }
        case CMD_MOTION_PWM_READ: {
            if (request->size != 4 || slots[index].kind != ROUTE_PWM) return STATUS_INVALID;
            uint32_t irq = save_and_disable_interrupts();
            const probe_pwm_session *pulse = &slots[index].logic.pulse;
            probe_pwm_result result = pulse->result;
            reply[0] = slots[index].status;
            reply[1] = (pulse->sampled ? 1 : 0) | (result.period_known ? 2 : 0) |
                (result.width_known ? 4 : 0) | (result.duty_known ? 8 : 0) | (result.after_known ? 16 : 0) |
                (result.before_known ? 32 : 0) | (result.coincident ? 64 : 0);
            reply[2] = ((result.levels & pulse->pins.pwm) ? 1 : 0) | ((result.levels & pulse->pins.direction) ? 2 : 0);
            probe_put32(reply + 3, slots[index].capture_overruns);
            restore_interrupts(irq);
            const uint32_t fields[] = {result.observed_ticks, result.pwm_edges, result.direction_edges, result.period,
                result.width, result.direction_after_pwm, result.pwm_after_direction};
            for (unsigned field = 0; field < sizeof fields / sizeof fields[0]; ++field)
                probe_put32(reply + 7 + 4 * field, fields[field]);
            *size = 35;
            return 0;
        }
        case CMD_MOTION_BRIDGE_LINK: {
            if (request->size < 10 || !data[4] || data[4] > PROBE_BRIDGE_LEGS || data[5] > 1) return STATUS_INVALID;
            unsigned count = data[4], stride = data[5] ? 11 : 3;
            uint32_t period = probe_get32(data + 6);
            if (request->size != 10 + count * stride || (period != 0) != (data[5] != 0)) return STATUS_INVALID;
            probe_bridge_leg legs[PROBE_BRIDGE_LEGS] = {0};
            for (unsigned leg = 0; leg < count; ++leg) {
                const uint8_t *fields = data + 10 + leg * stride;
                if (fields[0] >= 16 || fields[1] >= 16 || fields[2] > 3) return STATUS_INVALID;
                uint32_t high = UINT32_C(1) << fields[0], low = UINT32_C(1) << fields[1];
                legs[leg] = (probe_bridge_leg){.high = high, .low = low,
                    .active_high = (fields[2] & 1 ? high : 0) | (fields[2] & 2 ? low : 0)};
                if (period) {
                    legs[leg].phase = probe_get16(fields + 3);
                    legs[leg].width = probe_get16(fields + 5);
                    legs[leg].low_to_high = probe_get16(fields + 7);
                    legs[leg].high_to_low = probe_get16(fields + 9);
                }
            }
            probe_bridge_session bridge;
            if (!probe_bridge_init(&bridge, legs, count, period)) return STATUS_INVALID;
            uint32_t inputs = period ? 0 : bridge.pins, out = period ? bridge.pins : 0;
            if (!probe_motion_admit_pins(&routes, route, inputs, out)) return STATUS_CONFLICT;
            uint16_t status = replace_route(session, route, index, inputs, out, now);
            if (status) return status;
            route = probe_motion_allocate(&routes, route, inputs, out);
            if (!route) return STATUS_CONFLICT;
            slots[route - routes.route].kind = ROUTE_BRIDGE;
            slots[route - routes.route].logic.bridge = bridge;
            linked_reply(route, reply, size);
            return 0;
        }
        case CMD_MOTION_BRIDGE_READ: {
            if (request->size != 4 || slots[index].kind != ROUTE_BRIDGE) return STATUS_INVALID;
            uint32_t irq = save_and_disable_interrupts();
            const probe_bridge_session *bridge = &slots[index].logic.bridge;
            reply[0] = slots[index].status;
            reply[1] = bridge->count;
            reply[2] = bridge->sampled;
            probe_put32(reply + 3, slots[index].capture_overruns);
            probe_put32(reply + 7, bridge->observed_ticks);
            probe_put32(reply + 11, bridge->change_tick);
            probe_put16(reply + 15, bridge->changes);
            for (unsigned leg = 0; leg < bridge->count; ++leg) {
                const probe_bridge_leg *pins = &bridge->legs[leg];
                const probe_bridge_result *result = &bridge->result[leg];
                uint8_t *fields = reply + 17 + leg * 22;
                fields[0] = (result->levels & pins->high ? 1 : 0) | (result->levels & pins->low ? 2 : 0);
                fields[1] = (result->known[0] ? 1 : 0) | (result->known[1] ? 2 : 0);
                probe_put32(fields + 2, result->overlap);
                probe_put32(fields + 6, result->dead[0]);
                probe_put32(fields + 10, result->dead[1]);
                probe_put32(fields + 14, result->unresolved[0]);
                probe_put32(fields + 18, result->unresolved[1]);
            }
            *size = 17 + bridge->count * 22;
            restore_interrupts(irq);
            return 0;
        }
        case CMD_MOTION_ARM:
            return request->size == 8 ? arm(index, session, probe_get32(data + 4), now) : STATUS_INVALID;
        case CMD_MOTION_GRANT: {
            if (request->size != 4 || slots[index].kind != ROUTE_STEP) return STATUS_INVALID;
            uint32_t identity = macro_identity ? macro_identity() : 0;
            if (slots[index].session || !identity || !macro_invoke) return STATUS_CONFLICT;
            slots[index].grant = identity;
            return 0;
        }
        case CMD_MOTION_STOP: case CMD_MOTION_UNLINK:
            if (request->size != 4) return STATUS_INVALID;
            if (!release(index, MOTION_STOPPED)) return STATUS_CONFLICT;
            if (request->command == CMD_MOTION_UNLINK) route->handle = 0;
            return 0;
        case CMD_MOTION_READ: {
            if (slots[index].kind != ROUTE_STEP) return STATUS_INVALID;
            bool diagnostics = request->size == 5 && data[4] == 1;
            if (request->size != 4 && !diagnostics) return STATUS_INVALID;
            uint32_t irq = save_and_disable_interrupts();
            probe_motion_result result = route->engine.result;
            uint32_t capture_overruns = slots[index].capture_overruns;
            reply[0] = slots[index].status;
            restore_interrupts(irq);
            probe_put32(reply + 1, result.steps);
            probe_put32(reply + 5, (uint32_t)result.signed_steps);
            probe_put32(reply + 9, result.setup_violations);
            probe_put32(reply + 13, result.hold_violations);
            probe_put32(reply + 17, result.overruns);
            probe_put32(reply + 21, result.last_high_ticks);
            probe_put32(reply + 25, result.last_period_ticks);
            *size = 29;
            if (diagnostics) {
                probe_put32(reply + 29, capture_overruns);
                probe_put32(reply + 33, result.overruns - capture_overruns);
                *size = 37;
            }
            return 0;
        }
        default: return STATUS_UNSUPPORTED;
    }
}