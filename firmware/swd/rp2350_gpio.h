#ifndef PROBE_SWD_RP2350_GPIO_H
#define PROBE_SWD_RP2350_GPIO_H

#include "bitbang.h"

typedef struct {
    uint32_t half_period_us;
    uint8_t dio, clock;
} probe_swd_rp2350_gpio;

bool probe_swd_rp2350_gpio_init(probe_swd_rp2350_gpio *state, uint32_t half_period_us, probe_swd_bitbang_io *io);
void probe_swd_rp2350_gpio_prepare(probe_swd_rp2350_gpio *state);
uint8_t probe_swd_rp2350_pin_levels(uint8_t dio, uint8_t clock);
void probe_jtag_rp2350_prepare(void);
void probe_jtag_rp2350_release(void *context);
bool probe_jtag_rp2350_cycle(void *context, bool tms, bool tdi, bool *tdo);

#endif