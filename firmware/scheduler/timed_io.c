#include "scheduler/timed_io.h"
#include "scheduler/io_pulse.h"
#include "board/onboard.h"
#include "protocol/dispatch.h"
#include "resource/pio_dma.h"
#include "safety/progress_watchdog.h"
#include "swd/master.h"
#include "hardware/clocks.h"
#include "hardware/gpio.h"
#include "hardware/sync.h"
#include "hardware/timer.h"
#include "pico/time.h"
#include "io_edges.pio.h"
#include "io_pulse.pio.h"

enum { EDGE_OWNER = 7, PULSE_OWNER = 8, LEAD_US = 32, COMPLETION_SLACK_US = 16 };

static struct {
    probe_gpio_lease lease;
    probe_pio_dma edge, pulse;
    uint64_t epoch_earliest, epoch_latest, deadline, pending_release;
    bool began, level, watchdog, open_drain;
    uint64_t cutoff;
    uint8_t output;
    volatile bool revoked;
} timed;
static int cutoff_alarm = -1;

static void revoke_output(void) {
    if (timed.revoked) return;
    gpio_set_oeover(timed.output, GPIO_OVERRIDE_LOW);
    pio_sm_set_enabled(timed.pulse.pio, timed.pulse.sms[0], false);
    timed.revoked = true;
}

static void cutoff_irq(uint alarm) {
    (void)alarm;
    if (timed.cutoff && time_us_64() >= timed.cutoff) revoke_output();
}

static bool arm_cutoff(uint64_t cutoff) {
    timed.cutoff = cutoff;
    if (hardware_alarm_set_target((uint)cutoff_alarm, from_us_since_boot(cutoff))) revoke_output();
    return !timed.revoked;
}

bool probe_timed_io_callback_begin(void) {
    uint32_t interrupts = save_and_disable_interrupts();
    uint64_t now = time_us_64();
    uint64_t cutoff = now + TIMED_IO_CALLBACK_BUDGET_US;
    bool allowed = !timed.revoked && now < timed.deadline &&
                   arm_cutoff(cutoff < timed.deadline ? cutoff : timed.deadline);
    restore_interrupts(interrupts);
    return allowed;
}

bool probe_timed_io_callback_end(void) {
    uint32_t interrupts = save_and_disable_interrupts();
    if (time_us_64() >= timed.cutoff) revoke_output();
    bool allowed = !timed.revoked && arm_cutoff(timed.deadline);
    restore_interrupts(interrupts);
    return allowed;
}

void probe_timed_io_stop(void) {
    if (!timed.lease.session) return;
    probe_resources *resources = &timed.lease.session->resources;
    uint32_t interrupts = save_and_disable_interrupts();
    revoke_output();
    timed.cutoff = 0;
    hardware_alarm_cancel((uint)cutoff_alarm);
    restore_interrupts(interrupts);
    bool passive = probe_gpio_release(&timed.lease);
    probe_pio_dma_release(resources, &timed.pulse);
    probe_pio_dma_release(resources, &timed.edge);
    if (timed.watchdog) probe_watchdog_end_drive(passive);
    timed.watchdog = false;
    timed.pending_release = 0;
}

uint16_t probe_timed_io_start(probe_session *session, const probe_gpio_io *gpio, uint8_t input, uint8_t output,
                              uint64_t deadline) {
    bool open_drain = (output & TIMED_IO_OPEN_DRAIN) != 0;
    output &= ~TIMED_IO_OPEN_DRAIN;
    if (input >= 16 || output >= 16 || input == output) return STATUS_INVALID;
    if (timed.lease.session) return STATUS_CONFLICT;
    uint32_t mask = UINT32_C(1) << output;
    uint32_t hz = clock_get_hz(clk_sys);
    if (hz < 1000000 || hz % 1000000 || !gpio || deadline > session->deadline_us ||
        !board_data_inputs_valid(mask | (UINT32_C(1) << input)) ||
#if PROBE_RUNTIME_PINOUT
        !probe_swd_master_routed_inputs(session, mask, time_us_64()))
#else
        !probe_swd_master_locked_digital_inputs(session, mask, time_us_64()))
#endif
        return STATUS_DENIED;

    if (cutoff_alarm < 0) {
        cutoff_alarm = hardware_alarm_claim_unused(false);
        if (cutoff_alarm < 0) return STATUS_CONFLICT;
        hardware_alarm_set_callback((uint)cutoff_alarm, cutoff_irq);
    }

    probe_resources *resources = &session->resources;
    if (!probe_pio_dma_claim(resources, &timed.edge, EDGE_OWNER, &probe_io_timestamp_edges_program, 1, 0, NULL, 0) ||
        !probe_pio_dma_claim(resources, &timed.pulse, PULSE_OWNER, &probe_io_bounded_pulse_program, 1, 0, NULL, 0) ||
        !probe_gpio_acquire_mixed(&timed.lease, session, gpio, UINT32_C(1) << input, mask, time_us_64())) {
        probe_pio_dma_release(resources, &timed.pulse);
        probe_pio_dma_release(resources, &timed.edge);
        return STATUS_CONFLICT;
    }

    uint edge_sm = timed.edge.sms[0], pulse_sm = timed.pulse.sms[0];
    timed.output = output;
    timed.open_drain = open_drain;
    timed.revoked = false;
    pio_sm_config edge = probe_io_timestamp_edges_program_get_default_config(timed.edge.offset);
    pio_sm_config pulse = probe_io_bounded_pulse_program_get_default_config(timed.pulse.offset);
    sm_config_set_jmp_pin(&edge, input);
    sm_config_set_fifo_join(&edge, PIO_FIFO_JOIN_RX);
    sm_config_set_out_pins(&pulse, output, 1);
    sm_config_set_set_pins(&pulse, output, 1);
    sm_config_set_out_shift(&pulse, true, false, 32);
    sm_config_set_mov_status(&pulse, STATUS_TX_LESSTHAN, 3);
    sm_config_set_clkdiv_int_frac8(&edge, hz / 1000000, 0);
    sm_config_set_clkdiv_int_frac8(&pulse, hz / 1000000, 0);
    if (pio_sm_init(timed.edge.pio, edge_sm, timed.edge.offset, &edge) ||
        pio_sm_init(timed.pulse.pio, pulse_sm, timed.pulse.offset, &pulse) ||
        pio_sm_set_consecutive_pindirs(timed.pulse.pio, pulse_sm, output, 1, false) ||
        time_us_64() >= deadline || !probe_watchdog_begin_drive()) {
        probe_timed_io_stop();
        return STATUS_DENIED;
    }
    timed.watchdog = true;
    timed.began = false;
    timed.deadline = deadline;
    timed.edge.pio->fdebug = UINT32_C(1) << (PIO_FDEBUG_RXSTALL_LSB + edge_sm);
    gpio_set_drive_strength(output, GPIO_DRIVE_STRENGTH_2MA);
    gpio_set_slew_rate(output, GPIO_SLEW_RATE_SLOW);
    pio_gpio_init(timed.pulse.pio, output);
    if (open_drain) gpio_set_outover(output, GPIO_OVERRIDE_LOW);

    uint32_t masks[3] = {0};
    masks[pio_get_index(timed.edge.pio)] |= UINT32_C(1) << edge_sm;
    masks[pio_get_index(timed.pulse.pio)] |= UINT32_C(1) << pulse_sm;
    uint32_t interrupts = save_and_disable_interrupts();
    bool armed = arm_cutoff(deadline);
    timed.epoch_earliest = time_us_64();
    if (armed) pio_enable_sm_multi_mask_in_sync(pio1, masks[0], masks[1], masks[2]);
    timed.epoch_latest = time_us_64() + 1;
    restore_interrupts(interrupts);
    if (!armed) {
        probe_timed_io_stop();
        return STATUS_DENIED;
    }
    return 0;
}

bool probe_timed_io_pending(void) { return timed.pending_release != 0; }

uint8_t probe_timed_io_next(uint32_t *timestamp, uint32_t *level) {
    uint64_t now = time_us_64();
    if (!timed.lease.session || timed.revoked || now >= timed.deadline ||
        probe_deadline_reached(timed.lease.session, now) || !probe_watchdog_progress_drive()) return TIMED_IO_EXPIRED;
    uint edge_sm = timed.edge.sms[0], pulse_sm = timed.pulse.sms[0];
    if (timed.edge.pio->fdebug & (UINT32_C(1) << (PIO_FDEBUG_RXSTALL_LSB + edge_sm))) return TIMED_IO_OVERFLOW;
    if (timed.pending_release) {
        if (!pio_sm_is_rx_fifo_empty(timed.pulse.pio, pulse_sm)) {
            (void)pio_sm_get(timed.pulse.pio, pulse_sm);
            timed.pending_release = 0;
            return TIMED_IO_PULSE_DONE;
        } else if (now > timed.pending_release + COMPLETION_SLACK_US) return TIMED_IO_MISSED;
    }
    if (pio_sm_is_rx_fifo_empty(timed.edge.pio, edge_sm)) return TIMED_IO_EMPTY;
    uint32_t word = pio_sm_get(timed.edge.pio, edge_sm);
    if (!timed.began) {
        timed.began = true;
        timed.level = word != 0;
        return TIMED_IO_EMPTY;
    }
    uint64_t stamp;
    if (!probe_io_decode_pio_edge(0, word, &stamp) || stamp > UINT32_MAX) return TIMED_IO_OVERFLOW;
    timed.level = !timed.level;
    *timestamp = (uint32_t)stamp;
    *level = timed.level;
    return TIMED_IO_EDGE;
}

static uint8_t publish_pulse(uint32_t at, uint32_t width, uint32_t level) {
    if (!timed.lease.session || timed.revoked) return TIMED_PULSE_DENIED;
    uint64_t release = (uint64_t)at + width;
    const probe_io_pulse_window window = {at, release, timed.lease.mask, level ? timed.lease.mask : 0};
    uint32_t fifo[3];
    if (level > 1 || (timed.open_drain && level) || !probe_io_encode_pio_pulse(&window, 0, fifo)) return TIMED_PULSE_INVALID;
    uint64_t now = time_us_64();
    if (timed.epoch_earliest + at < now + LEAD_US) return TIMED_PULSE_LATE;
    if (now >= timed.deadline || probe_deadline_reached(timed.lease.session, now) ||
        timed.lease.session->mode != PROBE_COOPERATIVE) return TIMED_PULSE_DENIED;
    if (!probe_io_pulse_fits_deadline(timed.epoch_latest, release, timed.deadline, timed.lease.session->deadline_us) ||
        timed.epoch_latest + at > now + PROBE_IO_PULSE_MAX_US)
        return TIMED_PULSE_DENIED;
    if (timed.pending_release) return TIMED_PULSE_BUSY;
    uint sm = timed.pulse.sms[0];
    if (!pio_sm_is_tx_fifo_empty(timed.pulse.pio, sm)) return TIMED_PULSE_BUSY;
    for (size_t index = 0; index < 3; ++index) pio_sm_put(timed.pulse.pio, sm, fifo[index]);
    timed.pending_release = timed.epoch_latest + release;
    return TIMED_PULSE_OK;
}

uint8_t probe_timed_io_pulse(uint32_t at, uint32_t width, uint32_t level) {
    uint32_t interrupts = save_and_disable_interrupts();
    uint8_t result = publish_pulse(at, width, level);
    restore_interrupts(interrupts);
    return result;
}