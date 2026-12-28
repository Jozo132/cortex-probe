#include "controller.h"

enum { SWD_RESOURCE_OWNER = 4 };

static bool owns(const probe_swd_controller *controller, probe_swd_owner owner) {
    return controller && controller->backend && owner != PROBE_SWD_OWNER_NONE && controller->owner == owner;
}

bool probe_swd_claim(probe_swd_controller *controller, probe_swd_owner owner) {
    if (!controller || !controller->backend || !controller->backend->release ||
        (owner != PROBE_SWD_OWNER_MASTER && owner != PROBE_SWD_OWNER_DAP) ||
        controller->owner != PROBE_SWD_OWNER_NONE) return false;
    controller->owner = owner;
    return true;
}

bool probe_swd_release(probe_swd_controller *controller, probe_swd_owner owner) {
    if (!owns(controller, owner)) return false;
    probe_swd_reset(controller);
    return true;
}

void probe_swd_reset(probe_swd_controller *controller) {
    if (!controller) return;
    if (controller->owner != PROBE_SWD_OWNER_NONE && controller->backend && controller->backend->release) {
        controller->backend->release(controller->backend->context);
    }
    controller->owner = PROBE_SWD_OWNER_NONE;
}

probe_swd_result probe_swd_controller_select(probe_swd_controller *controller, probe_swd_owner owner) {
    return owns(controller, owner) ? probe_swd_select(controller->backend) : PROBE_SWD_DENIED;
}

probe_swd_result probe_swd_controller_select_v2(probe_swd_controller *controller, probe_swd_owner owner, uint32_t targetsel) {
    return owns(controller, owner) ? probe_swd_select_v2(controller->backend, targetsel) : PROBE_SWD_DENIED;
}

probe_swd_result probe_swd_controller_transfer(probe_swd_controller *controller, probe_swd_owner owner,
                                               bool ap, bool read, uint8_t address, uint32_t *value, unsigned attempts) {
    return owns(controller, owner) ? probe_swd_transfer_retry(controller->backend, ap, read, address, value, attempts) : PROBE_SWD_DENIED;
}

probe_swd_result probe_swd_controller_read_ap(probe_swd_controller *controller, probe_swd_owner owner,
                                              uint8_t address, uint32_t *value, unsigned attempts) {
    return owns(controller, owner) ? probe_swd_read_ap_retry(controller->backend, address, value, attempts) : PROBE_SWD_DENIED;
}

probe_swd_result probe_swd_controller_read_ap_register(probe_swd_controller *controller, probe_swd_owner owner,
                                                       uint8_t ap, uint8_t address, uint32_t *value, unsigned attempts) {
    if (!owns(controller, owner)) return PROBE_SWD_DENIED;
    if (!value || (address & 3u) || !attempts || attempts > 32) return PROBE_SWD_INVALID;
    uint32_t select = ((uint32_t)ap << 24) | (address & 0xf0u);
    probe_swd_result status = probe_swd_transfer_retry(controller->backend, false, false, 8, &select, attempts);
    if (status != PROBE_SWD_OK) return status;
    return probe_swd_read_ap_retry(controller->backend, address & 0x0cu, value, attempts);
}

static bool acquire_debug(probe_swd_lease *lease, probe_swd_controller *controller,
                          probe_session *session, probe_swd_owner owner, uint64_t now, const uint8_t *jtag, uint8_t dio, uint8_t clock) {
    if (!lease || lease->controller || !controller || !controller->backend || !controller->backend->release ||
        controller->owner != PROBE_SWD_OWNER_NONE || !session || session->stopped ||
        (session->mode != PROBE_COOPERATIVE && session->mode != PROBE_ISOLATED) ||
        probe_deadline_reached(session, now) || (owner != PROBE_SWD_OWNER_MASTER && owner != PROBE_SWD_OWNER_DAP)) return false;
    for (size_t slot = 0; slot < PROBE_RESOURCE_SLOTS; ++slot) {
        if (session->resources.driver[slot] == SWD_RESOURCE_OWNER ||
            (session->resources.observers[slot] & (UINT32_C(1) << (SWD_RESOURCE_OWNER - 1)))) return false;
    }
    if (dio == clock) return false;
    const probe_claim claims[] = {{RES_DEBUG, 0, true}, {RES_GPIO, dio, true}, {RES_GPIO, clock, true},
                                 {RES_GPIO, jtag ? jtag[2] : 18, true}, {RES_GPIO, jtag ? jtag[3] : 19, false}};
    if (!probe_claim_resources(&session->resources, SWD_RESOURCE_OWNER, claims, jtag ? 5 : 3)) return false;
    if (!probe_swd_claim(controller, owner)) {
        probe_release_resources(&session->resources, SWD_RESOURCE_OWNER);
        return false;
    }
    lease->controller = controller;
    lease->session = session;
    lease->owner = owner;
    return true;
}

bool probe_swd_lease_acquire(probe_swd_lease *lease, probe_swd_controller *controller,
                             probe_session *session, probe_swd_owner owner, uint64_t now) {
    return probe_swd_lease_acquire_pins(lease, controller, session, owner, now, 16, 17);
}

bool probe_swd_lease_acquire_pins(probe_swd_lease *lease, probe_swd_controller *controller,
                                  probe_session *session, probe_swd_owner owner, uint64_t now, uint8_t dio, uint8_t clock) {
    return acquire_debug(lease, controller, session, owner, now, NULL, dio, clock);
}

bool probe_jtag_lease_acquire(probe_swd_lease *lease, probe_swd_controller *controller,
                              probe_session *session, probe_swd_owner owner, uint64_t now, const uint8_t pins[4]) {
    return pins && acquire_debug(lease, controller, session, owner, now, pins, pins[0], pins[1]);
}

bool probe_swd_lease_release(probe_swd_lease *lease, probe_swd_owner owner) {
    if (!lease || !lease->controller || lease->owner != owner || lease->controller->owner != owner) return false;
    probe_swd_lease_reset(lease);
    return true;
}

void probe_swd_lease_reset(probe_swd_lease *lease) {
    if (!lease || !lease->controller || lease->controller->owner != lease->owner) return;
    probe_swd_reset(lease->controller);
    probe_release_resources(&lease->session->resources, SWD_RESOURCE_OWNER);
    lease->controller = NULL;
    lease->session = NULL;
    lease->owner = PROBE_SWD_OWNER_NONE;
}
