#ifndef PROBE_STIMULUS_H
#define PROBE_STIMULUS_H

#include "board/gpio_lease.h"
#include "protocol/wire.h"

uint16_t probe_stimulus_batch(probe_gpio_lease *lease, const probe_packet *request);
uint16_t probe_stimulus_command(probe_gpio_lease *, const probe_packet *, uint8_t *, uint32_t *);
bool probe_stimulus_active(void);
void probe_stimulus_cancel(void);
void probe_stimulus_service(uint64_t now);
bool probe_stimulus_take_completion(uint32_t *id, uint16_t *result);

#endif