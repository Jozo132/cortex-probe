#include "rp2350_gpio.h"

#include <stddef.h>

#include "pico/stdlib.h"
#include "pico/time.h"

enum { SWDIO_PIN = 16, SWCLK_PIN = 17, NRST_PIN = 22 };
enum { TMS_PIN = 16, TCK_PIN = 17, TDI_PIN = 18, TDO_PIN = 19 };

uint8_t probe_swd_rp2350_pin_levels(uint8_t dio, uint8_t clock) {
    return (uint8_t)((gpio_get(clock) ? 1u : 0u) | (gpio_get(dio) ? 2u : 0u) |
                     (gpio_get(NRST_PIN) ? 0x80u : 0u));
}

static bool clock_bit(void *context, bool high) {
    probe_swd_rp2350_gpio *state = context;
    gpio_put(state->clock, high);
    gpio_set_dir(state->clock, GPIO_OUT);
    gpio_set_oeover(state->clock, GPIO_OVERRIDE_NORMAL);
    return true;
}

static bool data_bit(void *context, bool high) {
    probe_swd_rp2350_gpio *state = context;
    gpio_put(state->dio, high);
    return true;
}

static bool direction(void *context, bool output) {
    probe_swd_rp2350_gpio *state = context;
    if (output) gpio_set_dir(state->dio, GPIO_OUT);
    gpio_set_oeover(state->dio, output ? GPIO_OVERRIDE_NORMAL : GPIO_OVERRIDE_LOW);
    return true;
}

static bool sample(void *context, bool *high) {
    probe_swd_rp2350_gpio *state = context;
    if (!high) return false;
    *high = gpio_get(state->dio);
    return true;
}

static void delay(void *context) {
    probe_swd_rp2350_gpio *state = context;
    busy_wait_us_32(state->half_period_us);
}

static void release(void *context) {
    probe_swd_rp2350_gpio *state = context;
    gpio_put(state->clock, false);
    gpio_set_oeover(state->dio, GPIO_OVERRIDE_LOW);
    gpio_set_oeover(state->clock, GPIO_OVERRIDE_LOW);
    gpio_disable_pulls(state->dio);
    gpio_disable_pulls(state->clock);
    gpio_init(state->dio);
    gpio_init(state->clock);
    gpio_set_oeover(state->dio, GPIO_OVERRIDE_LOW);
    gpio_set_oeover(state->clock, GPIO_OVERRIDE_LOW);
}

bool probe_swd_rp2350_gpio_init(probe_swd_rp2350_gpio *state, uint32_t half_period_us, probe_swd_bitbang_io *io) {
    if (!state || !io || !half_period_us || half_period_us > 1000) return false;
    state->half_period_us = half_period_us;
    state->dio = SWDIO_PIN;
    state->clock = SWCLK_PIN;
    *io = (probe_swd_bitbang_io){state, clock_bit, data_bit, direction, sample, delay, release};
    return true;
}

void probe_swd_rp2350_gpio_prepare(probe_swd_rp2350_gpio *state) {
    release(state);
    gpio_put(state->dio, false);
    gpio_put(state->clock, false);
    gpio_set_dir(state->dio, GPIO_OUT);
    gpio_set_dir(state->clock, GPIO_OUT);
}

void probe_jtag_rp2350_release(void *context) {
    (void)context;
    for (unsigned pin = TMS_PIN; pin <= TDO_PIN; ++pin) {
        gpio_set_oeover(pin, GPIO_OVERRIDE_LOW);
        gpio_set_dir(pin, GPIO_IN);
        gpio_disable_pulls(pin);
        gpio_init(pin);
        gpio_set_oeover(pin, GPIO_OVERRIDE_LOW);
    }
}

void probe_jtag_rp2350_prepare(void) {
    probe_jtag_rp2350_release(NULL);
    for (unsigned pin = TMS_PIN; pin <= TDI_PIN; ++pin) {
        gpio_put(pin, pin == TMS_PIN);
        gpio_set_dir(pin, GPIO_OUT);
        gpio_set_oeover(pin, GPIO_OVERRIDE_NORMAL);
    }
}

bool probe_jtag_rp2350_cycle(void *context, bool tms, bool tdi, bool *tdo) {
    gpio_put(TMS_PIN, tms);
    gpio_put(TDI_PIN, tdi);
    delay(context);
    gpio_put(TCK_PIN, true);
    if (tdo) *tdo = gpio_get(TDO_PIN);
    delay(context);
    gpio_put(TCK_PIN, false);
    return true;
}