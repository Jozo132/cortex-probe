#include "board/onboard.h"
#include "board/gpio_lease.h"
#include "pico/stdlib.h"
#include "hardware/structs/padsbank0.h"

#include <assert.h>
#include <string.h>

static test_io_bank io_bank;
static test_pads_bank pads_bank;
test_io_bank *io_bank0_hw = &io_bank;
test_pads_bank *pads_bank0_hw = &pads_bank;
static unsigned stage[30];
static bool just_initialized[30];
static uint32_t output_mask, output_value;
static bool data_test;
static bool receiver_safe;
static unsigned bad_function_pin = 30;

unsigned gpio_get_function(unsigned pin) { return pin == bad_function_pin ? 0 : GPIO_FUNC_SIO; }
unsigned gpio_get_dir(unsigned pin) { return (output_mask >> pin) & 1u; }
bool gpio_get(unsigned pin) { (void)pin; return false; }
void gpio_set_oeover(unsigned pin, unsigned value) {
    if (data_test) {
        if (value == GPIO_OVERRIDE_NORMAL) {
            assert(stage[pin] == 5);
            stage[pin] = 6;
        } else {
            assert(value == GPIO_OVERRIDE_LOW);
            stage[pin] = just_initialized[pin] ? 4 : 1;
        }
        just_initialized[pin] = false;
        return;
    }
    assert(value == GPIO_OVERRIDE_LOW && stage[pin] == 0);
    stage[pin] = 1;
}
void gpio_disable_pulls(unsigned pin) {
    assert(stage[pin] == 1 || (data_test && stage[pin] == 4));
    stage[pin] = 2;
}
void gpio_init(unsigned pin) {
    assert(stage[pin] == 2);
    stage[pin] = 3;
    if (data_test) just_initialized[pin] = true;
}
void gpio_set_pulls(unsigned pin, bool up, bool down) { (void)pin; (void)up; (void)down; assert(false); }
void gpio_put(unsigned pin, bool value) { (void)pin; (void)value; assert(false); }
void gpio_set_dir(unsigned pin, bool output) { (void)pin; (void)output; assert(false); }
void gpio_put_masked(uint32_t mask, uint32_t values) {
    assert(data_test && !(values & ~mask));
    for (unsigned pin = 0; pin < 16; ++pin) if (mask & (1u << pin)) {
        assert(stage[pin] == ((output_mask & (1u << pin)) ? 6u : 4u));
        stage[pin] = 5;
    }
    output_value = values;
}
void gpio_set_dir_out_masked(uint32_t mask) {
    assert(data_test);
    for (unsigned pin = 0; pin < 16; ++pin) if (mask & (1u << pin)) assert(stage[pin] == 6);
    output_mask |= mask;
}
void gpio_set_dir_in_masked(uint32_t mask) {
    assert(data_test);
    output_mask &= ~mask;
    for (unsigned pin = 0; pin < 16; ++pin) if (mask & (1u << pin)) {
        stage[pin] = 0;
        just_initialized[pin] = false;
    }
}
uint32_t gpio_get_all(void) { return UINT32_C(0xffff1234); }

static bool prepare_data(void *context, uint32_t mask) { (void)context; return board_data_prepare(mask); }
static bool drive_data(void *context, uint32_t mask, uint32_t values) { (void)context; return board_data_drive(mask, values); }
static bool release_data(void *context, uint32_t mask) { (void)context; return board_data_release(mask); }
static bool verify_receiver(void *context, uint32_t mask) { (void)context; return receiver_safe && mask; }
static uint32_t read_data(void *context) { (void)context; return board_data_read(); }

int main(void) {
    board_release_external();
    for (unsigned pin = 0; pin < 30; ++pin) {
        bool reserved = pin >= 23 && pin <= 25;
        assert(stage[pin] == (pin == 29 || reserved ? 0u : 3u));
    }
    memset(stage, 0, sizeof(stage));
    board_init();
    for (unsigned pin = 0; pin < 30; ++pin) assert(stage[pin] == (pin == 29 ? 0u : 3u));
    memset(stage, 0, sizeof(stage));
    data_test = true;
    assert(!board_data_inputs_valid(0) && !board_data_inputs_valid(0x10000));
    for (unsigned pin = 0; pin < 16; ++pin) pads_bank.io[pin] = PADS_BANK0_GPIO0_IE_BITS;
    assert(board_data_inputs_valid(0xffff));
    for (unsigned pin = 0; pin < 16; ++pin) {
        uint32_t mask = UINT32_C(1) << pin;
        bad_function_pin = pin;
        assert(!board_data_inputs_valid(mask));
        bad_function_pin = 30;
        output_mask = mask;
        assert(!board_data_inputs_valid(mask));
        output_mask = 0;
        pads_bank.io[pin] = 0;
        assert(!board_data_inputs_valid(mask));
        pads_bank.io[pin] = PADS_BANK0_GPIO0_IE_BITS | PADS_BANK0_GPIO0_ISO_BITS;
        assert(!board_data_inputs_valid(mask));
        pads_bank.io[pin] = PADS_BANK0_GPIO0_IE_BITS;
        io_bank.io[pin].status = IO_BANK0_GPIO0_STATUS_OETOPAD_BITS;
        assert(!board_data_inputs_valid(mask));
        io_bank.io[pin].status = 0;
        assert(board_data_inputs_valid(mask));
    }
    assert(!board_data_prepare(0) && !board_data_prepare(0x10000));
    assert(!board_data_drive(1, 2) && !board_data_release(0x10000));
    assert(!board_data_drive(1, 1));
    assert(board_data_prepare(0x8001));
    assert(!output_mask && stage[0] == 4 && stage[15] == 4);
    assert(board_data_drive(0x8001, 0x8000));
    assert(output_mask == 0x8001 && output_value == 0x8000);
    assert(board_data_read() == 0x1234);
    assert(board_data_release(0x8001) && !output_mask);
    assert(!board_data_drive(0x8001, 0));
    memset(stage, 0, sizeof(stage));
    probe_session session = {0};
    probe_gpio_lease lease = {0};
    const probe_gpio_io io = {NULL, prepare_data, drive_data, release_data, verify_receiver, read_data};
    receiver_safe = true;
    assert(probe_authorize_swd(&session, 250, 0));
    assert(probe_gpio_acquire(&lease, &session, &io, 0x8001, 0));
    assert(probe_gpio_configure(&lease, 1, 1, 1));
    assert(output_mask == 1 && output_value == 1);
    assert(probe_gpio_configure(&lease, 0x8000, 0x8000, 2));
    assert(output_mask == 0x8000 && output_value == 0x8000);
    receiver_safe = false;
    assert(!probe_gpio_configure(&lease, 0x8001, 1, 3));
    assert(!output_mask && !lease.session && !session.resources.driver[0] && !session.resources.driver[15]);
    return 0;
}