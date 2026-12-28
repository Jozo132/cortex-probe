#ifndef PROBE_SWD_RP2350_PIO_H
#define PROBE_SWD_RP2350_PIO_H

#include "transfer.h"
#include "safety/session.h"

bool probe_swd_pio_begin(probe_session *session, uint8_t dio, uint8_t clock, uint32_t hz,
                         probe_swd_backend *backend);
bool probe_swd_pio_set_clock(uint32_t hz);
void probe_swd_pio_end(void);
uint8_t probe_swd_pio_pin_levels(uint8_t dio, uint8_t clock);
bool probe_jtag_pio_begin(probe_session *session, uint32_t hz, const uint8_t pins[4]);
bool probe_jtag_pio_set_clock(uint32_t hz);
bool probe_jtag_pio_bits(void *context, bool tms, uint32_t tdi, unsigned count, uint32_t *tdo);
bool probe_jtag_pio_cycle(void *context, bool tms, bool tdi, bool *tdo);
void probe_jtag_pio_release(void *context);
void probe_jtag_pio_end(void);

#endif
