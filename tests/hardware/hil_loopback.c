#include "board/onboard.h"
#include "hil/rp2350.h"
#include "hardware/gpio.h"
#include "hardware/sync.h"
#include "hardware/watchdog.h"
#include "pico/stdio_usb.h"
#include "pico/stdlib.h"

#include <stdio.h>

static bool policy_allowed = true, watchdog_active;
static unsigned role, tick, phase, previous_step, previous_ab;
static uint32_t role_latency[2];
static int position;

bool probe_swd_master_routed_inputs(probe_session *session, uint32_t mask, uint64_t now) {
    (void)session; (void)now;
    return policy_allowed && mask == 12;
}
bool probe_watchdog_begin_drive(void) {
    if (watchdog_active) return false;
    watchdog_active = true;
    watchdog_enable(20, false);
    return true;
}
bool probe_watchdog_progress_drive(void) {
    if (!watchdog_active) return false;
    watchdog_update();
    return true;
}
void probe_watchdog_end_drive(bool passive) {
    if (passive) {
        watchdog_disable();
        watchdog_active = false;
    }
}

static bool prepare(void *context, uint32_t mask) { (void)context; return board_data_prepare(mask); }
static bool release(void *context, uint32_t mask) { (void)context; return board_data_release(mask); }
static uint32_t read_gpio(void *context) { (void)context; return board_data_read(); }
static bool simulate(void *context, uint16_t inputs, uint16_t *outputs) {
    (void)context;
    if (role == 0) {
        static const int8_t delta[4][4] = {{0, 1, -1, 0}, {-1, 0, 0, 1}, {1, 0, 0, -1}, {0, -1, 1, 0}};
        position += delta[previous_ab][inputs];
        previous_ab = inputs;
        *outputs = (uint16_t)((tick % 2 == 0 ? 4 : 0) | (tick < 8 ? 8 : 0));
    } else {
        static const uint16_t gray[4] = {0, 1, 3, 2};
        unsigned step = inputs & 1;
        if (step && !previous_step) phase = (phase + ((inputs & 2) ? 1u : 3u)) % 4;
        previous_step = step;
        *outputs = (uint16_t)(gray[phase] << 2);
    }
    ++tick;
    return true;
}

static void force_inputs(unsigned levels) {
    for (unsigned pin = 0; pin < 2; ++pin)
        gpio_set_inover(pin, levels & (1u << pin) ? GPIO_OVERRIDE_HIGH : GPIO_OVERRIDE_LOW);
}

static bool passive(void) {
    uint8_t status[2];
    for (unsigned pin = 2; pin < 4; ++pin)
        if (!board_gpio_status((uint8_t)pin, status) || (status[1] & 2)) return false;
    return true;
}

static bool run_role(probe_hil_rp2350 *hil, unsigned selected_role) {
    static const unsigned gray[] = {0, 1, 3, 2};
    role = selected_role;
    tick = phase = previous_step = previous_ab = 0;
    position = 0;
    force_inputs(0);
    if (!probe_hil_rp2350_acquire(hil, 3, 12)) return false;
    uint64_t next = time_us_64();
    for (unsigned index = 0; index < 16; ++index) {
        unsigned levels = selected_role ? (index % 2 == 0 ? 1u : 0u) | (index < 8 ? 2u : 0u) :
            gray[index < 8 ? (index + 1) % 4 : (15 - index) % 4];
        force_inputs(levels);
        busy_wait_until(from_us_since_boot(next));
        uint64_t started = time_us_64();
        uint16_t sampled, outputs;
        if (!probe_hil_rp2350_arm(hil, next + 2000) || !probe_hil_rp2350_valid(hil) ||
            !probe_hil_rp2350_sample(hil, &sampled) || !simulate(NULL, sampled & 3, &outputs) ||
            !probe_hil_rp2350_publish(hil, outputs)) return false;
        uint32_t latency = (uint32_t)(time_us_64() - started);
        if (latency > role_latency[selected_role]) role_latency[selected_role] = latency;
        if (!probe_hil_rp2350_arm(hil, next + 4000)) return false;
        next += 2000;
        unsigned observed = (board_data_read() >> 2) & 3;
        unsigned expected = selected_role ? gray[phase] : ((index % 2 == 0 ? 1u : 0u) | (index < 8 ? 2u : 0u));
        if (observed != expected) return false;
    }
    if (selected_role ? phase != 0 : position != 0) return false;
    return probe_hil_rp2350_release(hil) && passive();
}

static bool run_cutoff(probe_hil_rp2350 *hil) {
    role = tick = 0;
    force_inputs(0);
    uint64_t cutoff = time_us_64() + 2000;
    if (!probe_hil_rp2350_acquire(hil, 3, 12) || !probe_hil_rp2350_arm(hil, cutoff) ||
        !probe_hil_rp2350_publish(hil, 4)) return false;
    busy_wait_until(from_us_since_boot(hil->cutoff + 1000));
    bool released = passive() && hil->revoked;
    return released && probe_hil_rp2350_release(hil) && !watchdog_active;
}

static bool run_policy(probe_hil_rp2350 *hil) {
    role = tick = 0;
    force_inputs(0);
    if (!probe_hil_rp2350_acquire(hil, 3, 12) || !probe_hil_rp2350_arm(hil, time_us_64() + 5000) ||
        !probe_hil_rp2350_publish(hil, 4)) return false;
    policy_allowed = false;
    bool denied = !probe_hil_rp2350_publish(hil, 4);
    policy_allowed = true;
    return denied && probe_hil_rp2350_release(hil) && passive();
}

int main(void) {
    board_init();
    stdio_init_all();
    while (!stdio_usb_connected()) tight_loop_contents();
    probe_session session = {0};
    probe_hil_rp2350 hil = {0};
    const probe_gpio_io io = {.prepare = prepare, .release = release, .read = read_gpio};
    bool ready = board_data_prepare(3) && probe_authorize_swd(&session, 1000, time_us_64());
    bool controller = ready && probe_hil_rp2350_init(&hil, &session, &io) && run_role(&hil, 0);
    if (hil.lease.session) (void)probe_hil_rp2350_release(&hil);
    bool driver = ready && probe_hil_rp2350_init(&hil, &session, &io) && run_role(&hil, 1);
    if (hil.lease.session) (void)probe_hil_rp2350_release(&hil);
    bool cutoff = ready && probe_hil_rp2350_init(&hil, &session, &io) && run_cutoff(&hil);
    if (hil.lease.session) (void)probe_hil_rp2350_release(&hil);
    bool policy = ready && probe_hil_rp2350_init(&hil, &session, &io) && run_policy(&hil);
    if (hil.lease.session) (void)probe_hil_rp2350_release(&hil);
    board_release_external();
    printf("HIL_LOOPBACK controller=%u driver=%u cutoff=%u policy=%u passive=%u controller_latency_us=%lu driver_latency_us=%lu\n",
           controller, driver, cutoff, policy, passive(), (unsigned long)role_latency[0], (unsigned long)role_latency[1]);
    fflush(stdout);
    stdio_flush();
    if (getchar_timeout_us(2000000) == 'w') {
        role = tick = 0;
        force_inputs(0);
        bool armed = probe_hil_rp2350_init(&hil, &session, &io) && probe_hil_rp2350_acquire(&hil, 3, 12) &&
            probe_hil_rp2350_arm(&hil, time_us_64() + 2000) && probe_hil_rp2350_publish(&hil, 4) && !passive() && watchdog_active;
        printf("HIL_WATCHDOG armed=%u\n", armed);
        fflush(stdout);
        stdio_flush();
        if (armed) {
            (void)save_and_disable_interrupts();
            while (true) tight_loop_contents();
        }
        if (hil.lease.session) (void)probe_hil_rp2350_release(&hil);
        board_release_external();
    }
    watchdog_reboot(0, 0, 100);
    while (true) tight_loop_contents();
}