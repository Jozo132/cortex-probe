#include "hil/rp2350.h"
#if PROBE_BLACKPILL
#include "hil/devices.h"
#include "hil/stream.h"
#endif

#include "board/onboard.h"
#include "safety/progress_watchdog.h"
#include "swd/master.h"
#include "hardware/gpio.h"
#include "hardware/irq.h"
#include "hardware/sync.h"
#include "hardware/timer.h"
#include "pico.h"
#include "pico/time.h"

enum { HIL_TIMER_OWNER = 17 };
static probe_hil_rp2350 *alarm_owner;

static void __not_in_flash_func(revoke_locked)(probe_hil_rp2350 *hil) {
    hil->revoked = true;
    board_data_mark_revoked(hil->outputs);
    for (unsigned pin = 0; pin < PROBE_BOARD_DATA_GPIO_COUNT; ++pin)
        if (hil->outputs & (UINT32_C(1) << pin)) gpio_set_oeover(pin, GPIO_OVERRIDE_LOW);
}

static void __not_in_flash_func(cutoff_irq)(uint alarm) {
    probe_hil_rp2350 *hil = alarm_owner;
    if (hil && hil->alarm == (int)alarm && hil->cutoff && time_us_64() >= hil->cutoff) revoke_locked(hil);
}

uint64_t __not_in_flash_func(probe_hil_rp2350_now)(void) { return time_us_64(); }

bool __not_in_flash_func(probe_hil_rp2350_arm)(probe_hil_rp2350 *hil, uint64_t deadline) {
    if (hil->alarm < 0) {
        if (alarm_owner) return false;
        hil->alarm = hardware_alarm_claim_unused(false);
        if (hil->alarm < 0) return false;
        const probe_claim claim = {RES_TIMER, (uint8_t)hil->alarm, true};
        if (!probe_claim_resources(&hil->session->resources, HIL_TIMER_OWNER, &claim, 1)) {
            hardware_alarm_unclaim((uint)hil->alarm);
            hil->alarm = -1;
            return false;
        }
        alarm_owner = hil;
        irq_set_priority(hardware_alarm_get_irq_num((uint)hil->alarm), 0x00);
        hardware_alarm_set_callback((uint)hil->alarm, cutoff_irq);
        if (!probe_watchdog_begin_drive()) return false;
        hil->watchdog = true;
    }
    uint32_t interrupts = save_and_disable_interrupts();
    uint64_t now = time_us_64();
    if (hil->revoked || now >= deadline || (hil->cutoff && now >= hil->cutoff)) {
        revoke_locked(hil);
    } else {
        hil->cutoff = deadline;
        if (hardware_alarm_set_target((uint)hil->alarm, from_us_since_boot(deadline))) revoke_locked(hil);
    }
    bool valid = !hil->revoked;
    restore_interrupts(interrupts);
    return valid;
}

static bool __not_in_flash_func(hardware_valid)(probe_hil_rp2350 *hil) {
    uint32_t interrupts = save_and_disable_interrupts();
    if (hil->cutoff && time_us_64() >= hil->cutoff) revoke_locked(hil);
    bool valid = !hil->revoked && hil->watchdog;
    restore_interrupts(interrupts);
    return valid && probe_watchdog_progress_drive();
}

bool __not_in_flash_func(probe_hil_rp2350_valid)(probe_hil_rp2350 *hil) {
    uint64_t now = time_us_64();
    if (!hil->lease.session) {
        probe_session *s = hil->session;
        return s && !hil->outputs && !s->stopped && !s->dap_owned && s->mode != PROBE_REPLAY &&
               !probe_deadline_reached(s, now) && hardware_valid(hil);
    }
    return probe_gpio_service(&hil->lease, now) && hardware_valid(hil);
}

bool __not_in_flash_func(probe_hil_rp2350_sample)(probe_hil_rp2350 *hil, uint32_t *levels) {
    if (!hil->lease.session && levels) {
        *levels = 0;
        return !hil->outputs && probe_hil_rp2350_valid(hil);
    }
    uint32_t value;
    if (!levels || !probe_gpio_read(&hil->lease, &value, time_us_64())) return false;
    *levels = value;
    return true;
}

bool __not_in_flash_func(probe_hil_rp2350_publish)(probe_hil_rp2350 *hil, uint32_t outputs) {
    uint32_t mask = hil->outputs;
    if (!mask) return !outputs && probe_hil_rp2350_valid(hil);
#if PROBE_BLACKPILL
    if (module_stream_active()) {
        // Acquisition already read and validated all receiver rules.
        // Dispatch excludes SWD transfers and rerouting for this lease.
        if (outputs || !probe_swd_master_encoder_lease(hil->session, time_us_64()) ||
            !probe_hil_rp2350_valid(hil)) return false;
        if (hil->streaming) return true;
        uint32_t irq = save_and_disable_interrupts();
        if (!hil->revoked && hil->cutoff && time_us_64() < hil->cutoff) {
            module_stream_route();
            hil->streaming = true;
        }
        restore_interrupts(irq);
        return hil->streaming && probe_hil_rp2350_valid(hil);
    }
#endif
    // When an explicit receiver policy was validated at acquisition, dispatch
    // excludes SWD transfers and rerouting for this lease; verify the active
    // cooperative lease without issuing blocking SWD reads on every tick.
    bool granted = probe_swd_master_stream_grant(hil->session, mask)
        ? probe_swd_master_encoder_lease(hil->session, time_us_64())
        : probe_swd_master_routed_inputs(hil->session, mask, time_us_64());
    if (!granted || !probe_hil_rp2350_valid(hil)) return false;
    uint32_t interrupts = save_and_disable_interrupts();
    if (hil->revoked || !hil->cutoff || time_us_64() >= hil->cutoff) {
        revoke_locked(hil);
#if PROBE_BLACKPILL
    } else if (!module_devices_publish(mask, outputs)) {
#else
    } else if (!board_data_drive(mask, outputs)) {
#endif
        revoke_locked(hil);
    } else if (time_us_64() >= hil->cutoff) {
        revoke_locked(hil);
    }
    bool valid = !hil->revoked;
    restore_interrupts(interrupts);
    return valid;
}

bool probe_hil_rp2350_release(probe_hil_rp2350 *hil) {
    uint32_t interrupts = save_and_disable_interrupts();
    revoke_locked(hil);
    restore_interrupts(interrupts);
    if (hil->lease.session && !probe_gpio_release(&hil->lease)) return false;
    interrupts = save_and_disable_interrupts();
    if (hil->alarm >= 0) {
        hardware_alarm_cancel((uint)hil->alarm);
        hardware_alarm_set_callback((uint)hil->alarm, NULL);
        hardware_alarm_unclaim((uint)hil->alarm);
        probe_release_resources(&hil->session->resources, HIL_TIMER_OWNER);
        hil->alarm = -1;
        alarm_owner = NULL;
    }
    hil->cutoff = 0;
    restore_interrupts(interrupts);
    if (hil->watchdog) probe_watchdog_end_drive(true);
    hil->watchdog = false;
    hil->outputs = 0;
    return true;
}

bool probe_hil_rp2350_init(probe_hil_rp2350 *hil, probe_session *session, const probe_gpio_io *io) {
    if (!hil || hil->lease.session || !session || !io || !io->prepare || !io->release || !io->read) return false;
    *hil = (probe_hil_rp2350){.session = session, .io = io, .alarm = -1};
    return true;
}

bool probe_hil_rp2350_acquire(probe_hil_rp2350 *hil, uint32_t inputs, uint32_t outputs) {
    if (!hil || hil->lease.session || hil->alarm >= 0 || (inputs & outputs) ||
        (inputs && !board_data_inputs_valid(inputs)) ||
        (outputs && !probe_swd_master_routed_inputs(hil->session, outputs, time_us_64()))) return false;
    if (!inputs && !outputs) return true;
    bool acquired = probe_gpio_acquire_mixed(&hil->lease, hil->session, hil->io, inputs, outputs, time_us_64());
    hil->outputs = hil->lease.session ? outputs : 0;
    return acquired;
}