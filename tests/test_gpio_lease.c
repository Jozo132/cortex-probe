#include "board/gpio_lease.h"
#include "board/profile_a_input.h"
#include "scheduler/io_pulse.h"

#include <assert.h>

typedef struct {
    uint32_t prepared, outputs, levels, input;
    unsigned verifies, releases;
    bool receiver_safe, prepare_fails, drive_fails, release_fails;
} mock_gpio;

static bool prepare(void *context, uint32_t mask) {
    mock_gpio *gpio = context;
    assert(!(gpio->outputs & mask));
    gpio->prepared |= mask;
    return !gpio->prepare_fails;
}

static bool drive(void *context, uint32_t mask, uint32_t values) {
    mock_gpio *gpio = context;
    assert(gpio->receiver_safe && !(mask & ~gpio->prepared));
    gpio->outputs = mask;
    gpio->levels = values;
    return !gpio->drive_fails;
}

static bool release(void *context, uint32_t mask) {
    mock_gpio *gpio = context;
    if (gpio->release_fails) return false;
    gpio->outputs &= ~mask;
    gpio->prepared &= ~mask;
    ++gpio->releases;
    return true;
}

static bool verify(void *context, uint32_t mask) {
    mock_gpio *gpio = context;
    assert(mask);
    ++gpio->verifies;
    return gpio->receiver_safe;
}

static uint32_t read_inputs(void *context) { return ((mock_gpio *)context)->input; }

static void check_mixed_grants(void) {
    mock_gpio gpio = {.input = 0xffff, .receiver_safe = true};
    const probe_gpio_io io = {&gpio, prepare, drive, release, verify, read_inputs};
    probe_session session = {0};
    probe_gpio_lease lease = {0};
    assert(probe_authorize_swd(&session, 250, 0));
    assert(!probe_gpio_acquire_mixed(&lease, &session, &io, 3, 2, 0));
    assert(!gpio.prepared && !session.resources.observers[0]);

    const probe_claim occupied = {RES_GPIO, 1, true};
    assert(probe_claim_resources(&session.resources, 1, &occupied, 1));
    assert(!probe_gpio_acquire_mixed(&lease, &session, &io, 1, 2, 0));
    assert(!gpio.prepared && !session.resources.observers[0] && session.resources.driver[1] == 1);
    probe_release_resources(&session.resources, 1);

    assert(probe_gpio_acquire_mixed(&lease, &session, &io, 1, 2, 0));
    assert(gpio.prepared == 2 && session.resources.observers[0] && !session.resources.driver[0] && session.resources.driver[1]);
    assert(!probe_gpio_configure(&lease, 1, 1, 0) && !gpio.outputs && !gpio.verifies);
    assert(probe_gpio_configure(&lease, 2, 2, 0) && gpio.outputs == 2 && gpio.verifies == 1);
    uint32_t levels = 0;
    assert(probe_gpio_read(&lease, &levels, 0) && levels == 3);
    assert(!probe_gpio_service(&lease, 250000));
    assert(!gpio.prepared && !gpio.outputs && !session.resources.observers[0] && !session.resources.driver[1]);
}

static void check_profile_a_inputs(void) {
    assert(probe_profile_a_inputs_locked(0x80, 0x10080, 0));
    assert(!probe_profile_a_inputs_locked(0x180, 0x10080, 0));
    assert(!probe_profile_a_inputs_locked(0x80, 0x80, 0));
    assert(probe_profile_a_inputs_locked(0xf800, 0, 0x103c1));
    assert(!probe_profile_a_inputs_locked(0xf800, 0, 0x103c0));
    const uint32_t initial[4] = {UINT32_C(0x44444444), UINT32_C(0x00000444),
                                 UINT32_C(0x44000004), UINT32_C(0x00000044)};
    assert(!probe_profile_a_inputs_valid(0, initial[0], initial[1], initial[2], initial[3]));
    assert(!probe_profile_a_inputs_valid(0x10000, initial[0], initial[1], initial[2], initial[3]));
    assert(probe_profile_a_inputs_valid(0xffff, initial[0], initial[1], initial[2], initial[3]));
    const unsigned registers[16] = {0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 2, 2, 3, 3, 2};
    const unsigned shifts[16] = {0, 4, 8, 12, 16, 20, 24, 28, 0, 4, 8, 24, 28, 0, 4, 0};
    for (unsigned channel = 0; channel < 16; ++channel) {
        for (unsigned mode = 0; mode < 16; ++mode) {
            uint32_t config[4] = {initial[0], initial[1], initial[2], initial[3]};
            config[registers[channel]] = (config[registers[channel]] & ~(15u << shifts[channel])) | (mode << shifts[channel]);
            bool valid = mode == 4 || mode == 8;
            assert(probe_profile_a_inputs_valid(1u << channel, config[0], config[1], config[2], config[3]) == valid);
            assert(probe_profile_a_inputs_valid(0xffff, config[0], config[1], config[2], config[3]) == valid);
        }
    }
}

static void check_pulse_planning(void) {
    mock_gpio gpio = {.receiver_safe = true};
    const probe_gpio_io io = {&gpio, prepare, drive, release, verify, read_inputs};
    probe_session session = {0};
    probe_gpio_lease lease = {0};
    assert(probe_authorize_swd(&session, 250, 0));
    assert(probe_gpio_acquire_mixed(&lease, &session, &io, 1, 6, 0));

    uint64_t deadline = session.deadline_us;
    assert(probe_io_pulse_fits_deadline(deadline - 11, 11, deadline, deadline));
    assert(!probe_io_pulse_fits_deadline(deadline - 10, 11, deadline, deadline));
    assert(!probe_io_pulse_fits_deadline(deadline - 11, 11, deadline + 1, deadline));
    assert(!probe_io_pulse_fits_deadline(UINT64_MAX, 11, deadline, deadline));

    probe_io_edge edge = {90, 0};
    probe_io_pulse_request request = {30, 20, 6, 2};
    probe_io_pulse_window window = {0};
    assert(probe_io_plan_pulse(&lease, &edge, &request, 100, 5, 139, &window) == PROBE_IO_PULSE_EXPIRES);
    assert(probe_io_plan_pulse(&lease, &edge, &request, 116, 5, 140, &window) == PROBE_IO_PULSE_LATE);
    edge.input = 1;
    assert(probe_io_plan_pulse(&lease, &edge, &request, 100, 5, 140, &window) == PROBE_IO_PULSE_DENIED);
    edge.input = 0;
    edge.at = UINT64_MAX - 1;
    assert(probe_io_plan_pulse(&lease, &edge, &request, UINT64_MAX, 5, UINT64_MAX, &window) == PROBE_IO_PULSE_INVALID);
    edge.at = 90;
    assert(!window.mask && !window.assert_at);
    assert(probe_io_plan_pulse(&lease, &edge, &request, 100, 5, 140, &window) == PROBE_IO_PULSE_PLANNED);
    assert(window.assert_at == 120 && window.release_at == 140 && window.mask == 6 && window.levels == 2);
    uint32_t fifo[3] = {0};
    assert(!probe_io_encode_pio_pulse(&window, 100, fifo));
    window.mask = 2;
    assert(!probe_io_encode_pio_pulse(&window, 100, fifo));
    window.release_at = 139;
    assert(probe_io_encode_pio_pulse(&window, 100, fifo));
    assert(fifo[0] == 1 && fifo[1] == 4 && fifo[2] == UINT32_MAX - 3);
    window.levels = 0;
    window.release_at = 123;
    assert(probe_io_encode_pio_pulse(&window, 112, fifo));
    assert(!fifo[0] && !fifo[1] && fifo[2] == UINT32_MAX);
    uint64_t observed_at = 0;
    assert(probe_io_decode_pio_edge(90, UINT32_MAX, &observed_at) && observed_at == 96);
    assert(probe_io_decode_pio_edge(90, UINT32_MAX - 2, &observed_at) && observed_at == 104);
    assert(!probe_io_decode_pio_edge(UINT64_MAX - 6, UINT32_MAX - 1, &observed_at) && observed_at == 104);
    for (uint32_t sample = 0; sample < 4; ++sample) {
        assert(probe_io_decode_pio_edge(0, UINT32_MAX - sample, &observed_at));
        for (uint32_t delay = 502; delay <= 902; delay += 400) {
            uint64_t target = observed_at + delay;
            for (int adjustment = -1; adjustment <= 1; ++adjustment) {
                uint64_t assertion = target + adjustment;
                window = (probe_io_pulse_window){assertion, assertion + 403, 2, 0};
                assert(probe_io_encode_pio_pulse(&window, 0, fifo) == (adjustment == 0));
                if (!adjustment) assert(8 + 4 * (uint64_t)(UINT32_MAX - fifo[2]) == target);
            }
        }
    }
    assert(!gpio.verifies && !gpio.outputs);
    assert(probe_gpio_release(&lease));
    assert(probe_io_plan_pulse(&lease, &edge, &request, 100, 5, 140, &window) == PROBE_IO_PULSE_DENIED);
}

int main(void) {
    assert(probe_profile_a_encoder_receivers(3, 0x10003, 0, 0x22aa4444, 0));
    assert(probe_profile_a_encoder_receivers(0x1800, 0, 0x100c0, 0, 0x44000002));
    assert(!probe_profile_a_encoder_receivers(1, 0x10003, 0, 0x44444444, 0));
    assert(!probe_profile_a_encoder_receivers(0x103, 0x10103, 0, 0x44444444, 0));
    assert(!probe_profile_a_encoder_receivers(3, 3, 0, 0x44444444, 0));
    assert(!probe_profile_a_encoder_receivers(3, 0x10003, 0, 0x44444442, 0));
    check_profile_a_inputs();
    check_mixed_grants();
    check_pulse_planning();
    mock_gpio gpio = {.receiver_safe = true, .input = 0xaaaa};
    const probe_gpio_io io = {&gpio, prepare, drive, release, verify, read_inputs};
    probe_gpio_lease lease = {0}, other = {0};
    probe_session session = {0};
    assert(!probe_gpio_acquire(&lease, &session, &io, 3, 0));
    assert(probe_authorize_swd(&session, 250, 0));
    const probe_claim conflict = {RES_GPIO, 1, true};
    assert(probe_claim_resources(&session.resources, 6, &conflict, 1));
    assert(!probe_gpio_acquire(&lease, &session, &io, 3, 0) && !gpio.prepared);
    probe_release_resources(&session.resources, 6);
    assert(probe_gpio_acquire(&lease, &session, &io, 3, 0));
    assert(!probe_gpio_acquire(&other, &session, &io, 4, 0));
    assert(!probe_gpio_configure(&lease, 4, 4, 0) && !gpio.outputs);
    assert(!probe_gpio_configure(&lease, 1, 2, 0) && !gpio.outputs);
    assert(probe_gpio_configure(&lease, 3, 2, 0));
    assert(gpio.outputs == 3 && gpio.levels == 2 && gpio.verifies == 1);
    assert(probe_gpio_configure(&lease, 1, 1, 1));
    assert(gpio.outputs == 1 && gpio.levels == 1 && gpio.verifies == 2);
    uint32_t value = 0;
    assert(probe_gpio_read(&lease, &value, 1) && value == 2);
    gpio.receiver_safe = false;
    assert(!probe_gpio_configure(&lease, 3, 0, 2));
    assert(!gpio.outputs && !lease.session && !session.resources.driver[0] && !session.resources.driver[1]);
    gpio.receiver_safe = true;
    assert(probe_gpio_acquire(&lease, &session, &io, 1, 3));
    assert(probe_gpio_configure(&lease, 1, 1, 3));
    assert(!probe_gpio_service(&lease, 250000));
    assert(!gpio.outputs && !lease.session && !session.resources.driver[0]);
    probe_release(&session);
    assert(probe_authorize_swd(&session, 250, 300000));
    gpio.prepare_fails = true;
    assert(!probe_gpio_acquire(&lease, &session, &io, 3, 300000));
    assert(!gpio.prepared && !lease.session && !session.resources.driver[0] && !session.resources.driver[1]);
    gpio.prepare_fails = false;
    assert(probe_gpio_acquire(&lease, &session, &io, 3, 300000));
    gpio.drive_fails = true;
    assert(!probe_gpio_configure(&lease, 3, 2, 300000));
    assert(!gpio.outputs && !lease.session && !session.resources.driver[0] && !session.resources.driver[1]);
    gpio.drive_fails = false;
    assert(probe_gpio_acquire(&lease, &session, &io, 1, 300000));
    assert(probe_gpio_configure(&lease, 1, 1, 300000));
    session.stopped = true;
    assert(!probe_gpio_service(&lease, 300001));
    assert(!gpio.outputs && !lease.session && !session.resources.driver[0]);
    session.stopped = false;
    assert(probe_gpio_acquire(&lease, &session, &io, 1, 300002));
    assert(probe_gpio_configure(&lease, 1, 1, 300002));
    gpio.release_fails = true;
    assert(!probe_gpio_release(&lease) && lease.session == &session && session.resources.driver[0] && gpio.outputs);
    assert(!probe_gpio_configure(&lease, 1, 0, 300003) && gpio.levels == 1);
    gpio.release_fails = false;
    assert(probe_gpio_release(&lease) && !lease.session && !session.resources.driver[0] && !gpio.outputs);
    return 0;
}