#include "manager.h"

static const uint8_t capacities[RES_COUNT] = {30, 12, 96, 16, 2, 2, 2, 12, 52, 2, 8, 1};

static size_t slot_for(probe_claim claim) {
    if ((unsigned)claim.kind >= RES_COUNT || claim.index >= capacities[claim.kind] ||
        (!claim.exclusive && claim.kind != RES_GPIO)) {
        return PROBE_RESOURCE_SLOTS;
    }
    size_t slot = claim.index;
    for (unsigned kind = 0; kind < (unsigned)claim.kind; ++kind) {
        slot += capacities[kind];
    }
    return slot;
}

bool probe_claim_resources(probe_resources *resources, uint8_t owner,
                           const probe_claim *claims, size_t count) {
    if (!owner || owner > 32 || count > PROBE_RESOURCE_SLOTS || (!claims && count)) {
        return false;
    }
    for (size_t index = 0; index < count; ++index) {
        size_t slot = slot_for(claims[index]);
        if (slot >= PROBE_RESOURCE_SLOTS ||
            (claims[index].exclusive && resources->driver[slot] && resources->driver[slot] != owner)) {
            return false;
        }
    }
    for (size_t index = 0; index < count; ++index) {
        size_t slot = slot_for(claims[index]);
        if (claims[index].exclusive) {
            resources->driver[slot] = owner;
        } else {
            resources->observers[slot] |= UINT32_C(1) << (owner - 1);
        }
    }
    return true;
}

void probe_release_resources(probe_resources *resources, uint8_t owner) {
    if (!owner || owner > 32) {
        return;
    }
    for (size_t slot = 0; slot < PROBE_RESOURCE_SLOTS; ++slot) {
        resources->observers[slot] &= ~(UINT32_C(1) << (owner - 1));
        if (resources->driver[slot] == owner) {
            resources->driver[slot] = 0;
        }
    }
}