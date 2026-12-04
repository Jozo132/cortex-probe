#include "master.h"

#include "board/profile_a_input.h"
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
static probe_dap_config dap_config = {.wait_retries = 2};
static uint32_t dap_half_period_us = 2;

static bool begin(probe_session *session, probe_swd_owner owner, uint64_t now, uint32_t half_period_us) {
    if (lease.controller || !probe_swd_rp2350_gpio_init(&gpio, half_period_us, &io) ||
        !probe_swd_bitbang_init(&bitbang, &io, &backend)) return false;
    controller.backend = &backend;
    if (!probe_swd_lease_acquire(&lease, &controller, session, owner, now)) return false;
    probe_swd_rp2350_gpio_prepare(&gpio);
    return true;
}

typedef struct {
    probe_session *session;
    uint64_t now;
} dap_context;

static bool dap_active(dap_context *context) {
    return lease.session == context->session && lease.owner == PROBE_SWD_OWNER_DAP &&
        !context->session->stopped && !probe_deadline_reached(context->session, context->now);
}

static bool dap_connect(void *opaque) {
    dap_context *context = opaque;
    if (dap_active(context)) {
        probe_renew(context->session, context->now);
        return true;
    }
    if (lease.controller || !probe_authorize_swd(context->session, 30000, context->now)) return false;
    if (!begin(context->session, PROBE_SWD_OWNER_DAP, context->now, dap_half_period_us)) {
        probe_release(context->session);
        return false;
    }
    dap_config.match_mask = 0;
    context->session->dap_owned = true;
    return true;
}

static void dap_disconnect(void *opaque) {
    dap_context *context = opaque;
    if (lease.session == context->session && probe_swd_lease_release(&lease, PROBE_SWD_OWNER_DAP))
        probe_release(context->session);
}

static bool dap_clock(void *opaque, uint32_t hz) {
    dap_context *context = opaque;
    if (hz < 1000) return false;
    dap_half_period_us = hz >= 500000u ? 1u : (499999u / hz) + 1u;
    if (dap_active(context)) gpio.half_period_us = dap_half_period_us;
    return true;
}

static bool dap_sequence(void *opaque, const uint8_t *bits, unsigned count) {
    dap_context *context = opaque;
    if (!dap_active(context)) return false;
    probe_renew(context->session, context->now);
    bool ok = true;
    for (unsigned index = 0; index < count && ok; ++index)
        ok = backend.write_bit(backend.context, ((bits[index / 8] >> (index % 8)) & 1u) != 0);
    backend.release(backend.context);
    return ok;
}

static probe_swd_result dap_transfer(void *opaque, bool ap, bool read, uint8_t address, uint32_t *value, unsigned attempts) {
    dap_context *context = opaque;
    if (!dap_active(context)) return PROBE_SWD_DENIED;
    probe_renew(context->session, context->now);
    return probe_swd_controller_transfer(&controller, PROBE_SWD_OWNER_DAP, ap, read, address, value, attempts);
}

static uint8_t dap_pins(void *opaque) {
    (void)opaque;
    return probe_swd_rp2350_pin_levels();
}

size_t probe_swd_dap_command(probe_session *session, uint8_t packet[PROBE_DAP_SIZE], size_t size,
                             const char *serial, uint64_t now) {
    dap_context context = {session, now};
    const probe_dap_io dap = {&context, dap_connect, dap_disconnect, dap_clock, dap_sequence,
                              dap_transfer, dap_pins, &dap_config};
    return probe_dap_reply(packet, size, serial, &dap);
}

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

static bool memory_read32(uint32_t address, uint32_t *value) {
    return transfer((uint8_t[]){1, 0, 4}, &address) == PROBE_SWD_OK &&
           transfer((uint8_t[]){1, 1, 12}, value) == PROBE_SWD_OK &&
           transfer((uint8_t[]){0, 1, 12}, value) == PROBE_SWD_OK;
}

bool probe_swd_master_locked_inputs(probe_session *session, uint32_t mask, uint64_t now) {
    if (lease.session != session || lease.owner != PROBE_SWD_OWNER_MASTER || session->stopped ||
        session->mode != PROBE_COOPERATIVE || probe_deadline_reached(session, now)) return false;
    uint32_t select = 0, csw = 0x23000052u, value, lock_a, lock_b, modes[4];
    if (transfer((uint8_t[]){0, 0, 8}, &select) != PROBE_SWD_OK ||
        transfer((uint8_t[]){1, 0, 0}, &csw) != PROBE_SWD_OK ||
        transfer((uint8_t[]){0, 1, 12}, &value) != PROBE_SWD_OK) return false;
    return memory_read32(0x40010818u, &lock_a) && (lock_a & 0x107ffu) == 0x107ffu &&
           memory_read32(0x40010c18u, &lock_b) && (lock_b & 0x103c1u) == 0x103c1u &&
           memory_read32(0x40010800u, &modes[0]) && memory_read32(0x40010804u, &modes[1]) &&
           memory_read32(0x40010c00u, &modes[2]) && memory_read32(0x40010c04u, &modes[3]) &&
           probe_profile_a_receivers_valid(mask, modes[0], modes[1], modes[2], modes[3], true);
}

uint16_t probe_swd_master_command(probe_session *session, const probe_packet *request,
                                  uint8_t *data, uint32_t *size, uint64_t now) {
    if (request->command == CMD_SWD_BEGIN) {
        uint32_t half_period_us = request->size == 8 ? probe_get32(request->payload + 4) : 2;
        if (!begin(session, PROBE_SWD_OWNER_MASTER, now, half_period_us)) return STATUS_CONFLICT;
        for (unsigned index = 0; index < 8; ++index) transfer_counts[index] = 0;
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