#include "board/onboard.h"
#include "pico/stdlib.h"
#include "hardware/structs/padsbank0.h"

#include <assert.h>
#include <string.h>

static test_io_bank io_bank;
static test_pads_bank pads_bank;
test_io_bank *io_bank0_hw = &io_bank;
test_pads_bank *pads_bank0_hw = &pads_bank;
static unsigned stage[30];
static uint32_t output_mask, output_value;
static bool data_test;

unsigned gpio_get_function(unsigned pin) { (void)pin; return 5; }
bool gpio_get(unsigned pin) { (void)pin; return false; }
void gpio_set_oeover(unsigned pin, unsigned value) {
    if (data_test) {
        if (value == GPIO_OVERRIDE_NORMAL) assert((output_mask & (1u << pin)) && stage[pin] == 4);
        else assert(value == GPIO_OVERRIDE_LOW);
        if (value == GPIO_OVERRIDE_LOW && !stage[pin]) stage[pin] = 1;
        else if (value == GPIO_OVERRIDE_LOW && stage[pin] == 3) stage[pin] = 4;
        return;
    }
    assert(value == GPIO_OVERRIDE_LOW && stage[pin] == 0);
    stage[pin] = 1;
}
void gpio_disable_pulls(unsigned pin) {
    assert(stage[pin] == 1);
    stage[pin] = 2;
}
void gpio_init(unsigned pin) {
    assert(stage[pin] == 2);
    stage[pin] = 3;
}
void gpio_set_pulls(unsigned pin, bool up, bool down) { (void)pin; (void)up; (void)down; assert(false); }
void gpio_put(unsigned pin, bool value) { (void)pin; (void)value; assert(false); }
void gpio_set_dir(unsigned pin, bool output) { (void)pin; (void)output; assert(false); }
void gpio_put_masked(uint32_t mask, uint32_t values) {
    assert(data_test && !(values & ~mask));
    for (unsigned pin = 0; pin < 16; ++pin) if (mask & (1u << pin)) assert(stage[pin] == 4);
    output_value = values;
}
void gpio_set_dir_out_masked(uint32_t mask) { assert(data_test); output_mask |= mask; }
void gpio_set_dir_in_masked(uint32_t mask) {
    assert(data_test);
    output_mask &= ~mask;
    for (unsigned pin = 0; pin < 16; ++pin) if (mask & (1u << pin)) stage[pin] = 0;
}
uint32_t gpio_get_all(void) { return UINT32_C(0xffff1234); }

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
    return 0;
}