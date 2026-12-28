#ifndef PROBE_SWD_CONTROLLER_H
#define PROBE_SWD_CONTROLLER_H

#include "transfer.h"
#include "safety/session.h"

typedef enum { PROBE_SWD_OWNER_NONE, PROBE_SWD_OWNER_MASTER, PROBE_SWD_OWNER_DAP } probe_swd_owner;

typedef struct {
    const probe_swd_backend *backend;
    probe_swd_owner owner;
} probe_swd_controller;

typedef struct {
    probe_swd_controller *controller;
    probe_session *session;
    probe_swd_owner owner;
} probe_swd_lease;

bool probe_swd_claim(probe_swd_controller *controller, probe_swd_owner owner);
bool probe_swd_release(probe_swd_controller *controller, probe_swd_owner owner);
void probe_swd_reset(probe_swd_controller *controller);
probe_swd_result probe_swd_controller_select(probe_swd_controller *controller, probe_swd_owner owner);
probe_swd_result probe_swd_controller_select_v2(probe_swd_controller *controller, probe_swd_owner owner, uint32_t targetsel);
probe_swd_result probe_swd_controller_transfer(probe_swd_controller *controller, probe_swd_owner owner,
                                               bool ap, bool read, uint8_t address, uint32_t *value, unsigned attempts);
probe_swd_result probe_swd_controller_read_ap(probe_swd_controller *controller, probe_swd_owner owner,
                                              uint8_t address, uint32_t *value, unsigned attempts);
probe_swd_result probe_swd_controller_read_ap_register(probe_swd_controller *controller, probe_swd_owner owner,
                                                       uint8_t ap, uint8_t address, uint32_t *value, unsigned attempts);
bool probe_swd_lease_acquire(probe_swd_lease *lease, probe_swd_controller *controller,
                             probe_session *session, probe_swd_owner owner, uint64_t now);
bool probe_swd_lease_acquire_pins(probe_swd_lease *lease, probe_swd_controller *controller,
                                  probe_session *session, probe_swd_owner owner, uint64_t now, uint8_t dio, uint8_t clock);
bool probe_jtag_lease_acquire(probe_swd_lease *lease, probe_swd_controller *controller,
                              probe_session *session, probe_swd_owner owner, uint64_t now, const uint8_t pins[4]);
bool probe_swd_lease_release(probe_swd_lease *lease, probe_swd_owner owner);
void probe_swd_lease_reset(probe_swd_lease *lease);

#endif
