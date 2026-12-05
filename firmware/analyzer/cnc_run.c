#include "cnc_run.h"

#include "board/onboard.h"
#include "board/profile_a_input.h"
#include "cnc_plant.h"
#include "hardware/gpio.h"
#include "hardware/irq.h"
#include "hardware/sync.h"
#include "pico/time.h"
#include "safety/progress_watchdog.h"
#include "swd/master.h"

enum { TRACE_SIZE = 4096, TICK_US = 100, LATE_US = 50, HOST_SILENCE_US = 250000,
       EVENTS = GPIO_IRQ_EDGE_RISE | GPIO_IRQ_EDGE_FALL,
       FAULT_TRACE = 1, FAULT_STEP = 2, FAULT_LATE = 4, FAULT_PLANT = 8, FAULT_AUTH = 16, FAULT_RELEASE = 32 };
enum { WATCHED = 0xe730 };

typedef struct { uint32_t time; uint16_t levels, changed; } trace_event;

static struct {
    probe_gpio_lease *volatile lease;
    cnc_plant plant;
    uint64_t deadline, host_deadline, next_tick;
    uint32_t mask, missed_step;
    volatile uint32_t fault, read, write;
    volatile uint32_t ticks;
    uint32_t watchdog_tick;
    repeating_timer_t timer;
    bool timer_armed;
    uint32_t steps[CNC_AXES], rise[CNC_AXES], fall[CNC_AXES], dir[CNC_AXES];
    uint16_t levels;
    uint8_t seen_fall;
    trace_event trace[TRACE_SIZE];
} run;

static const uint32_t pairs[CNC_AXES] = {3, 0xc0, 0x1800};
static const unsigned direction_pin[CNC_AXES] = {15, 13, 14};

bool probe_cnc_active(void) { return run.lease != NULL; }

static void append(uint32_t time, uint16_t levels, uint16_t changed) {
    if (run.write - run.read >= TRACE_SIZE) { run.fault |= FAULT_TRACE; return; }
    run.trace[run.write % TRACE_SIZE] = (trace_event){time, levels, changed};
    ++run.write;
}

static void edges(unsigned pin, uint32_t event) {
    uint16_t bit = (uint16_t)(1u << pin);
    if (!(WATCHED & bit) || !probe_cnc_active() || run.fault) return;
    uint32_t now = time_us_32();
    if (event == EVENTS || (event != GPIO_IRQ_EDGE_RISE && event != GPIO_IRQ_EDGE_FALL)) {
        run.fault |= FAULT_TRACE;
        return;
    }
    bool high = event == GPIO_IRQ_EDGE_RISE;
    if (high == !!(run.levels & bit)) { run.fault |= FAULT_TRACE; return; }
    if (high) run.levels |= bit;
    else run.levels &= (uint16_t)~bit;
    append(now, run.levels, bit);
    for (unsigned axis = 0; axis < CNC_AXES; ++axis) {
        if (!(run.mask & pairs[axis])) continue;
        if (pin == direction_pin[axis]) {
            if ((run.levels & (1u << (8 + axis))) ||
                ((run.seen_fall & (1u << axis)) && now - run.fall[axis] < 10u)) run.fault |= FAULT_STEP;
            run.dir[axis] = now;
        } else if (pin == 8 + axis) {
            if (high) {
                if (now - run.dir[axis] < 15u) run.fault |= FAULT_STEP;
                run.rise[axis] = now;
                ++run.steps[axis];
                if (axis == 0 && run.steps[axis] == run.missed_step) {
                    cnc_plant_config *config = &run.plant.axes[0].config;
                    config->disturbance = CNC_MISSED_STEP;
                    config->start_tick = (uint32_t)run.plant.tick + config->delay_ticks;
                    config->duration_ticks = 1;
                    config->miss_percent = 100;
                }
                if (!cnc_plant_accept_step(&run.plant, axis, (run.levels & (1u << direction_pin[axis])) != 0))
                    run.fault |= FAULT_PLANT;
            } else {
                if (now - run.rise[axis] < 15u || now - run.rise[axis] > 25u) run.fault |= FAULT_STEP;
                run.fall[axis] = now;
                run.seen_fall |= (uint8_t)(1u << axis);
            }
        }
    }
}

void probe_cnc_cancel(void) {
    if (!probe_cnc_active()) return;
    uint32_t irq = save_and_disable_interrupts();
    gpio_set_dir_in_masked(run.mask);
    if (run.timer_armed) cancel_repeating_timer(&run.timer);
    run.timer_armed = false;
    for (unsigned pin = 0; pin < 16; ++pin)
        if (WATCHED & (1u << pin)) gpio_set_irq_enabled(pin, EVENTS, false);
    gpio_set_irq_callback(NULL);
    bool passive = board_data_prepare(run.mask) && board_data_inputs_valid(run.mask);
    run.lease = NULL;
    if (!passive) run.fault |= FAULT_RELEASE;
    restore_interrupts(irq);
    probe_watchdog_end_drive(passive);
}

static bool plant_alarm(repeating_timer_t *timer) {
    (void)timer;
    uint64_t now = time_us_64();
    if (!probe_cnc_active()) return false;
    if (now > run.next_tick + LATE_US) run.fault |= FAULT_LATE;
    if (run.fault || now >= run.deadline || !gpio_get(22)) {
        if (!gpio_get(22)) run.fault |= FAULT_AUTH;
        gpio_set_dir_in_masked(run.mask);
        return false;
    }
    run.next_tick += TICK_US;
    if (cnc_plant_tick(&run.plant)) {
        uint32_t levels = cnc_plant_levels(&run.plant);
        uint16_t pins = (uint16_t)(((levels & 3) | ((levels & 12) << 4) | ((levels & 48) << 7)) & run.mask);
        uint16_t changed = (run.levels ^ pins) & (uint16_t)run.mask;
        if (changed && !run.fault) {
            gpio_put_masked(run.mask, pins);
            run.levels = (run.levels & (uint16_t)~run.mask) | pins;
            append(time_us_32(), run.levels, changed);
        }
    }
    ++run.ticks;
    return true;
}

void probe_cnc_service(uint64_t now) {
    if (!probe_cnc_active()) return;
    if (!probe_swd_master_encoder_lease(run.lease->session, now) || run.lease->release_pending ||
        now >= run.host_deadline || !gpio_get(22))
        run.fault |= FAULT_AUTH;
    if (run.fault || now >= run.deadline) { probe_cnc_cancel(); return; }
    uint32_t ticks = run.ticks;
    if (ticks == run.watchdog_tick) return;
    run.watchdog_tick = ticks;
    if (!probe_watchdog_progress_drive()) probe_cnc_cancel();
}

uint16_t probe_cnc_command(probe_gpio_lease *lease, const probe_packet *request, uint8_t *data, uint32_t *size) {
    if (request->command == CMD_CNC_STOP || request->command == CMD_CNC_STATUS || request->command == CMD_CNC_READ) {
        if (request->size) return STATUS_INVALID;
        if (request->command == CMD_CNC_STOP) { probe_cnc_cancel(); return 0; }
        if (request->command == CMD_CNC_READ) {
            unsigned count = 0;
            while (run.read != run.write && count < 7) {
                trace_event event = run.trace[run.read % TRACE_SIZE];
                ++run.read;
                probe_put32(data + 8 * count, event.time);
                probe_put16(data + 8 * count + 4, event.levels);
                probe_put16(data + 8 * count + 6, event.changed);
                ++count;
            }
            *size = 8 * count;
            return 0;
        }
        uint64_t now = time_us_64();
        if (probe_cnc_active() && now < run.host_deadline) run.host_deadline = now + HOST_SILENCE_US;
        probe_put32(data, run.fault);
        probe_put32(data + 4, run.write - run.read);
        for (unsigned axis = 0; axis < CNC_AXES; ++axis) probe_put32(data + 8 + 4 * axis, run.steps[axis]);
        data[20] = probe_cnc_active();
        *size = 21;
        return 0;
    }
    if (request->size != 10) return STATUS_INVALID;
    uint32_t mask = probe_get16(request->payload), duration = probe_get32(request->payload + 2);
    uint32_t missed = probe_get32(request->payload + 6);
    if (!mask || (mask & ~PROBE_PROFILE_A_ENCODER_MASK) || duration < 1000 || duration > 10000000) return STATUS_INVALID;
    uint64_t now = time_us_64();
    if (probe_cnc_active() || lease->mask != 0xffffu || lease->outputs || !board_data_inputs_valid(0xffffu) ||
        !probe_gpio_service(lease, now) || !probe_swd_master_encoder_inputs(lease->session, mask, now)) return STATUS_DENIED;
    now = time_us_64();
    if (!probe_gpio_service(lease, now) || !gpio_get(22) || (gpio_get_all() & 0x700u)) return STATUS_DENIED;
    cnc_plant_config config[CNC_AXES] = {{.delay_ticks = 1, .acceleration = 256, .max_speed = 256, .edges_per_step = 1}};
    config[1] = config[2] = config[0];
    config[0].seed = 42;
    if (!cnc_plant_init(&run.plant, config) || !probe_watchdog_begin_drive()) return STATUS_CONFLICT;

    run.fault = run.read = run.write = run.seen_fall = run.ticks = run.watchdog_tick = 0;
    run.mask = mask;
    run.missed_step = missed;
    run.levels = (uint16_t)(gpio_get_all() & ~mask);
    run.deadline = now + duration;
    run.host_deadline = now + HOST_SILENCE_US;
    for (unsigned axis = 0; axis < CNC_AXES; ++axis) {
        run.steps[axis] = run.rise[axis] = run.fall[axis] = 0;
        run.dir[axis] = (uint32_t)now - 100u;
    }
    append((uint32_t)now, run.levels, 0);
    run.lease = lease;
    gpio_set_irq_callback(edges);
    for (unsigned pin = 0; pin < 16; ++pin)
        if (WATCHED & (1u << pin)) {
            gpio_acknowledge_irq(pin, EVENTS);
            gpio_set_irq_enabled(pin, EVENTS, true);
        }
    irq_set_enabled(IO_IRQ_BANK0, true);
    if (!board_data_drive(mask, 0)) { probe_cnc_cancel(); return STATUS_CONFLICT; }
    run.next_tick = time_us_64() + TICK_US;
    run.timer_armed = add_repeating_timer_us(-TICK_US, plant_alarm, NULL, &run.timer);
    if (!run.timer_armed) {
        probe_cnc_cancel();
        return STATUS_CONFLICT;
    }
    return 0;
}