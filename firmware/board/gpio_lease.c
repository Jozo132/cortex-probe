#include "gpio_lease.h"
#include "onboard.h"
#ifdef PROBE_BLACKPILL
#include "pico.h"
#define PROBE_TIME_CRITICAL(fn) __not_in_flash_func(fn)
#else
#define PROBE_TIME_CRITICAL(fn) fn
#endif

enum { GPIO_OWNER = 5 };

bool probe_gpio_release(probe_gpio_lease *lease) {
    if (!lease || !lease->session) return false;
    if (lease->mask && !lease->io->release(lease->io->context, lease->mask)) {
        lease->release_pending = true;
        return false;
    }
    probe_release_resources(&lease->session->resources, GPIO_OWNER);
    *lease = (probe_gpio_lease){0};
    return true;
}

bool PROBE_TIME_CRITICAL(probe_gpio_service)(probe_gpio_lease *lease, uint64_t now) {
    if (!lease || !lease->session) return false;
    if (lease->release_pending || lease->session->stopped || lease->session->dap_owned ||
        (lease->session->mode != PROBE_COOPERATIVE && (lease->mask || lease->session->mode != PROBE_OBSERVE)) || probe_deadline_reached(lease->session, now)) {
        probe_gpio_release(lease);
        return false;
    }
    return true;
}

bool probe_gpio_acquire(probe_gpio_lease *lease, probe_session *session, const probe_gpio_io *io,
                        uint32_t mask, uint64_t now) {
    return probe_gpio_acquire_mixed(lease, session, io, 0, mask, now);
}

bool probe_gpio_acquire_mixed(probe_gpio_lease *lease, probe_session *session, const probe_gpio_io *io,
                             uint32_t observe_mask, uint32_t drive_mask, uint64_t now) {
    if (!lease || lease->session || !session || session->stopped || session->dap_owned ||
        (session->mode != PROBE_COOPERATIVE && (drive_mask || session->mode != PROBE_OBSERVE)) || probe_deadline_reached(session, now) ||
        !io || !io->prepare || !io->release || !io->read ||
        !(observe_mask | drive_mask) || (observe_mask & drive_mask) ||
        ((observe_mask | drive_mask) & ~PROBE_BOARD_DATA_GPIO_MASK)) return false;
    for (size_t slot = 0; slot < PROBE_RESOURCE_SLOTS; ++slot) {
        if (session->resources.driver[slot] == GPIO_OWNER) return false;
    }
    probe_claim claims[PROBE_BOARD_DATA_GPIO_COUNT];
    size_t count = 0;
    for (uint8_t pin = 0; pin < PROBE_BOARD_DATA_GPIO_COUNT; ++pin) {
        uint32_t bit = UINT32_C(1) << pin;
        if ((observe_mask | drive_mask) & bit) claims[count++] = (probe_claim){RES_GPIO, pin, (drive_mask & bit) != 0};
    }
    if (!probe_claim_resources(&session->resources, GPIO_OWNER, claims, count)) return false;
    *lease = (probe_gpio_lease){.session = session, .io = io, .mask = drive_mask, .observe_mask = observe_mask};
    if (drive_mask && !io->prepare(io->context, drive_mask)) {
        probe_gpio_release(lease);
        return false;
    }
    return true;
}

bool probe_gpio_configure(probe_gpio_lease *lease, uint32_t outputs, uint32_t values, uint64_t now) {
    if (!probe_gpio_service(lease, now)) return false;
    if ((outputs & ~lease->mask) || (values & ~outputs)) return false;
    uint32_t removed = lease->outputs & ~outputs;
    uint32_t added = outputs & ~lease->outputs;
    if ((removed && !lease->io->release(lease->io->context, removed)) ||
        (added && !lease->io->prepare(lease->io->context, added)) ||
        (outputs && (!lease->io->drive || !lease->io->verify_receiver ||
                 !lease->io->verify_receiver(lease->io->context, outputs) ||
                     !lease->io->drive(lease->io->context, outputs, values)))) {
        probe_gpio_release(lease);
        return false;
    }
    lease->outputs = outputs;
    return true;
}

bool PROBE_TIME_CRITICAL(probe_gpio_read)(probe_gpio_lease *lease, uint32_t *value, uint64_t now) {
    if (!value || !probe_gpio_service(lease, now)) return false;
    *value = lease->io->read(lease->io->context) & (lease->mask | lease->observe_mask);
    return true;
}