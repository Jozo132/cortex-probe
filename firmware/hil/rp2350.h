#ifndef PROBE_HIL_RP2350_H
#define PROBE_HIL_RP2350_H

#include "board/gpio_lease.h"

typedef struct {
    probe_gpio_lease lease;
    probe_session *session;
    const probe_gpio_io *io;
    uint64_t cutoff;
    uint16_t outputs;
    int alarm;
    volatile bool revoked;
    bool watchdog, streaming;
} probe_hil_rp2350;

uint64_t probe_hil_rp2350_now(void);
bool probe_hil_rp2350_init(probe_hil_rp2350 *hil, probe_session *session, const probe_gpio_io *io);
bool probe_hil_rp2350_acquire(probe_hil_rp2350 *hil, uint16_t inputs, uint16_t outputs);
bool probe_hil_rp2350_arm(probe_hil_rp2350 *hil, uint64_t deadline);
bool probe_hil_rp2350_valid(probe_hil_rp2350 *hil);
bool probe_hil_rp2350_sample(probe_hil_rp2350 *hil, uint16_t *levels);
bool probe_hil_rp2350_publish(probe_hil_rp2350 *hil, uint16_t outputs);
bool probe_hil_rp2350_release(probe_hil_rp2350 *hil);

#endif