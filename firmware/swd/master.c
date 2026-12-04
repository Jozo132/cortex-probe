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

void probe_swd_master_reset(void) {
    probe_swd_lease_reset(&lease);
}

uint16_t probe_swd_master_command(probe_session *session, const probe_packet *request,
                                  uint8_t *data, uint32_t *size, uint64_t now) {
    if (request->command == CMD_SWD_BEGIN) {
        if (!probe_swd_rp2350_gpio_init(&gpio, 2, &io) || !probe_swd_bitbang_init(&bitbang, &io, &backend))
            return STATUS_UNSUPPORTED;
        controller.backend = &backend;
        if (!probe_swd_lease_acquire(&lease, &controller, session, PROBE_SWD_OWNER_MASTER, now)) return STATUS_CONFLICT;
        probe_swd_rp2350_gpio_prepare(&gpio);
        return 0;
    }
    if (lease.session != session || lease.owner != PROBE_SWD_OWNER_MASTER ||
        session->mode != PROBE_COOPERATIVE || session->stopped || probe_deadline_reached(session, now)) return STATUS_DENIED;
    probe_swd_result result;
    uint32_t value = 0;
    if (request->command == CMD_SWD_SELECT) {
        result = probe_swd_controller_select(&controller, PROBE_SWD_OWNER_MASTER);
    } else if (request->command == CMD_SWD_TRANSFER) {
        value = probe_get32(request->payload + 3);
        result = probe_swd_controller_transfer(&controller, PROBE_SWD_OWNER_MASTER,
                    request->payload[0] != 0, request->payload[1] != 0, request->payload[2], &value, 3);
    } else {
        return STATUS_UNSUPPORTED;
    }
    data[0] = (uint8_t)result;
    probe_put32(data + 1, value);
    *size = 5;
    return 0;
}