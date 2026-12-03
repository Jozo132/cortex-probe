#include "controller.h"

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