#ifndef PROBE_SWD_RP2350_GPIO_H
#define PROBE_SWD_RP2350_GPIO_H

#include "bitbang.h"

typedef struct {
    uint32_t half_period_us;
} probe_swd_rp2350_gpio;

bool probe_swd_rp2350_gpio_init(probe_swd_rp2350_gpio *state, uint32_t half_period_us, probe_swd_bitbang_io *io);
void probe_swd_rp2350_gpio_prepare(probe_swd_rp2350_gpio *state);
uint8_t probe_swd_rp2350_pin_levels(void);

#endif