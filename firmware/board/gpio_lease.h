#ifndef PROBE_GPIO_LEASE_H
#define PROBE_GPIO_LEASE_H

#include "safety/session.h"

typedef struct {
    void *context;
    bool (*prepare)(void *context, uint32_t mask);
    bool (*drive)(void *context, uint32_t mask, uint32_t values);
    bool (*release)(void *context, uint32_t mask);
    bool (*verify_receiver)(void *context, uint32_t mask);
    uint32_t (*read)(void *context);
} probe_gpio_io;

typedef struct {
    probe_session *session;
    const probe_gpio_io *io;
    uint32_t mask, observe_mask, outputs;
    bool release_pending;
} probe_gpio_lease;

bool probe_gpio_acquire(probe_gpio_lease *lease, probe_session *session, const probe_gpio_io *io,
                        uint32_t mask, uint64_t now);
bool probe_gpio_acquire_mixed(probe_gpio_lease *lease, probe_session *session, const probe_gpio_io *io,
                             uint32_t observe_mask, uint32_t drive_mask, uint64_t now);
bool probe_gpio_configure(probe_gpio_lease *lease, uint32_t outputs, uint32_t values, uint64_t now);
bool probe_gpio_read(probe_gpio_lease *lease, uint32_t *value, uint64_t now);
bool probe_gpio_service(probe_gpio_lease *lease, uint64_t now);
bool probe_gpio_release(probe_gpio_lease *lease);

#endif