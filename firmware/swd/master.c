#include "master.h"

#include "bitbang.h"
#include "controller.h"
#include "rp2350_gpio.h"

static probe_swd_rp2350_gpio gpio;
static probe_swd_bitbang_io io;
static probe_swd_bitbang bitbang;
static probe_swd_backend backend;
static probe_swd_controller controller;
static probe_swd_lease lease;
static uint32_t transfer_counts[8];

static probe_swd_result transfer(const uint8_t *item, uint32_t *value) {
    unsigned attempts = 3;
    probe_swd_result result;
    do {
        result = probe_swd_controller_transfer(&controller, PROBE_SWD_OWNER_MASTER,
                    item[0] != 0, item[1] != 0, item[2], value, 1);
        if ((unsigned)result < 8) ++transfer_counts[result];
    } while (result == PROBE_SWD_WAIT && --attempts);
    return result;
}

void probe_swd_master_reset(void) {
    probe_swd_lease_reset(&lease);
}

uint16_t probe_swd_master_command(probe_session *session, const probe_packet *request,
                                  uint8_t *data, uint32_t *size, uint64_t now) {
    if (request->command == CMD_SWD_BEGIN) {
        uint32_t half_period_us = request->size == 8 ? probe_get32(request->payload + 4) : 2;
        if (!probe_swd_rp2350_gpio_init(&gpio, half_period_us, &io) || !probe_swd_bitbang_init(&bitbang, &io, &backend))
            return STATUS_UNSUPPORTED;
        controller.backend = &backend;
        if (!probe_swd_lease_acquire(&lease, &controller, session, PROBE_SWD_OWNER_MASTER, now)) return STATUS_CONFLICT;
        for (unsigned index = 0; index < 8; ++index) transfer_counts[index] = 0;
        probe_swd_rp2350_gpio_prepare(&gpio);
        return 0;
    }
    if (lease.session != session || lease.owner != PROBE_SWD_OWNER_MASTER ||
        session->mode != PROBE_COOPERATIVE || session->stopped || probe_deadline_reached(session, now)) return STATUS_DENIED;
    probe_swd_result result;
    uint32_t value = 0;
    if (request->command == CMD_SWD_STATS) {
        for (unsigned index = 0; index < 8; ++index) probe_put32(data + 4 * index, transfer_counts[index]);
        *size = 32;
        return 0;
    }
    if (request->command == CMD_SWD_BATCH) {
        data[0] = 0;
        for (unsigned index = 0; index < request->payload[0]; ++index) {
            const uint8_t *item = request->payload + 1 + 7 * index;
            value = probe_get32(item + 3);
            result = transfer(item, &value);
            data[1 + 5 * index] = (uint8_t)result;
            probe_put32(data + 2 + 5 * index, value);
            ++data[0];
            if (result != PROBE_SWD_OK) break;
        }
        *size = 1u + 5u * data[0];
        return 0;
    }
    if (request->command == CMD_SWD_SELECT) {
        result = probe_swd_controller_select(&controller, PROBE_SWD_OWNER_MASTER);
    } else if (request->command == CMD_SWD_TRANSFER) {
        value = probe_get32(request->payload + 3);
        result = transfer(request->payload, &value);
    } else {
        return STATUS_UNSUPPORTED;
    }
    data[0] = (uint8_t)result;
    probe_put32(data + 1, value);
    *size = 5;
    return 0;
}