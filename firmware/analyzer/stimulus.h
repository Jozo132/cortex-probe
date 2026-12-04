#ifndef PROBE_STIMULUS_H
#define PROBE_STIMULUS_H

#include "board/gpio_lease.h"
#include "protocol/wire.h"

uint16_t probe_stimulus_batch(probe_gpio_lease *lease, const probe_packet *request);

#endif