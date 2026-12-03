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

unsigned gpio_get_function(unsigned pin) { (void)pin; return 5; }
bool gpio_get(unsigned pin) { (void)pin; return false; }
void gpio_set_oeover(unsigned pin, unsigned value) {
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

int main(void) {
    board_release_external();
    for (unsigned pin = 0; pin < 30; ++pin) {
        bool reserved = pin >= 23 && pin <= 25;
        assert(stage[pin] == (pin == 29 || reserved ? 0u : 3u));
    }
    memset(stage, 0, sizeof(stage));
    board_init();
    for (unsigned pin = 0; pin < 30; ++pin) assert(stage[pin] == (pin == 29 ? 0u : 3u));
    return 0;
}