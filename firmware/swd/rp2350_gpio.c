#include "rp2350_gpio.h"

#include "pico/stdlib.h"
#include "pico/time.h"

enum { SWDIO_PIN = 16, SWCLK_PIN = 17, NRST_PIN = 22 };

uint8_t probe_swd_rp2350_pin_levels(void) {
    return (uint8_t)((gpio_get(SWCLK_PIN) ? 1u : 0u) | (gpio_get(SWDIO_PIN) ? 2u : 0u) |
                     (gpio_get(NRST_PIN) ? 0x80u : 0u));
}

static bool clock_bit(void *context, bool high) {
    (void)context;
    gpio_put(SWCLK_PIN, high);
    gpio_set_dir(SWCLK_PIN, GPIO_OUT);
    gpio_set_oeover(SWCLK_PIN, GPIO_OVERRIDE_NORMAL);
    return true;
}

static bool data_bit(void *context, bool high) {
    (void)context;
    gpio_put(SWDIO_PIN, high);
    return true;
}

static bool direction(void *context, bool output) {
    (void)context;
    if (output) gpio_set_dir(SWDIO_PIN, GPIO_OUT);
    gpio_set_oeover(SWDIO_PIN, output ? GPIO_OVERRIDE_NORMAL : GPIO_OVERRIDE_LOW);
    return true;
}

static bool sample(void *context, bool *high) {
    (void)context;
    if (!high) return false;
    *high = gpio_get(SWDIO_PIN);
    return true;
}

static void delay(void *context) {
    probe_swd_rp2350_gpio *state = context;
    busy_wait_us_32(state->half_period_us);
}

static void release(void *context) {
    (void)context;
    gpio_put(SWCLK_PIN, false);
    gpio_set_oeover(SWDIO_PIN, GPIO_OVERRIDE_LOW);
    gpio_set_oeover(SWCLK_PIN, GPIO_OVERRIDE_LOW);
    gpio_disable_pulls(SWDIO_PIN);
    gpio_disable_pulls(SWCLK_PIN);
    gpio_init(SWDIO_PIN);
    gpio_init(SWCLK_PIN);
    gpio_set_oeover(SWDIO_PIN, GPIO_OVERRIDE_LOW);
    gpio_set_oeover(SWCLK_PIN, GPIO_OVERRIDE_LOW);
}

bool probe_swd_rp2350_gpio_init(probe_swd_rp2350_gpio *state, uint32_t half_period_us, probe_swd_bitbang_io *io) {
    if (!state || !io || !half_period_us || half_period_us > 1000) return false;
    state->half_period_us = half_period_us;
    *io = (probe_swd_bitbang_io){state, clock_bit, data_bit, direction, sample, delay, release};
    return true;
}

void probe_swd_rp2350_gpio_prepare(probe_swd_rp2350_gpio *state) {
    release(state);
    gpio_put(SWDIO_PIN, false);
    gpio_put(SWCLK_PIN, false);
    gpio_set_dir(SWDIO_PIN, GPIO_OUT);
    gpio_set_dir(SWCLK_PIN, GPIO_OUT);
}