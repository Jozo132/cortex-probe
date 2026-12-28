#include "master.h"

#include "board/profile_a_input.h"
#include "controller.h"
#include "jtag/sequence.h"
#include "rp2350_pio.h"
#include "receiver_policy.h"

#include <string.h>

static probe_swd_backend backend;
static probe_swd_controller controller;
static probe_swd_lease lease;
static uint32_t transfer_counts[8];
static probe_dap_config dap_config = {.wait_retries = 2};
static uint32_t dap_clock_hz = 250000;
static bool jtag_active;
static uint8_t jtag_pins[4] = {16, 17, 18, 19};
static uint8_t swdio_pin = 16, swclk_pin = 17;
static uint32_t active_half_period_us = 2, active_pio_hz;
static uint32_t routed_outputs;
static probe_session *open_harness_session;
static uint32_t open_harness_mask;
static uint8_t receiver_gpio[PINOUT_CHANNELS];
static probe_receiver_policy receiver_policy;
static uint8_t receiver_policy_pads[2 * PINOUT_CHANNELS];
static bool receiver_policy_configured, routed_policy;
static const probe_swd_backend jtag_backend = {.release = probe_jtag_pio_release};
static void idle_release(void *context) { (void)context; }

bool probe_swd_master_receiver_policy(const uint8_t *data, size_t size, const uint8_t *pads) {
    if (lease.controller) return false;
    if (!size) {
        receiver_policy_configured = false;
        routed_policy = false;
        return true;
    }
    static probe_receiver_policy candidate;
    if (!pads || !probe_receiver_policy_parse(&candidate, data, size)) return false;
    for (unsigned channel = 0; channel < PINOUT_CHANNELS; ++channel)
        if ((candidate.channels & (1u << channel)) && !probe_get16(pads + 2 * channel)) return false;
    receiver_policy = candidate;
    memcpy(receiver_policy_pads, pads, sizeof receiver_policy_pads);
    receiver_policy_configured = true;
    routed_policy = false;
    return true;
}

void probe_jtag_master_routes(const uint8_t *pins) {
    for (unsigned i = 0; i < 4; ++i) jtag_pins[i] = pins ? pins[i] : 16 + i;
}

bool probe_swd_master_routes(uint8_t dio, uint8_t clock, uint32_t outputs, const uint8_t *pads) {
    static const uint8_t package_pins[] = {
        10, 11, 12, 13, 14, 15, 16, 17, 29, 30, 31, 32, 33, 0, 0, 0,
        18, 19, 20, 0, 40, 41, 42, 43, 45, 46, 21, 22, 25, 26, 27, 28,
    };
    if (lease.controller || dio > 17 || clock > 17 || dio == clock || ((1u << dio | 1u << clock) & outputs)) return false;
    if (!pads) {
        for (unsigned channel = 0; channel < PINOUT_CHANNELS; ++channel) receiver_gpio[channel] = 0;
        swdio_pin = dio;
        swclk_pin = clock;
        routed_outputs = outputs;
        routed_policy = false;
        open_harness_session = NULL;
        open_harness_mask = 0;
        return true;
    }
    bool use_policy = receiver_policy_configured && !memcmp(pads, receiver_policy_pads, sizeof receiver_policy_pads);
    if (use_policy && (outputs & ~receiver_policy.channels)) return false;
    uint8_t resolved[PINOUT_CHANNELS] = {0};
    for (unsigned channel = 0; channel < PINOUT_CHANNELS; ++channel) {
        if (!(outputs & (1u << channel))) continue;
        uint16_t pad = probe_get16(pads + 2 * channel);
        if (use_policy) {
            if (!pad) return false;
            continue;
        }
        unsigned gpio_index = 0;
        while (gpio_index < sizeof(package_pins) && package_pins[gpio_index] != pad) ++gpio_index;
        if (!pad || gpio_index == sizeof(package_pins)) return false;
        resolved[channel] = (uint8_t)gpio_index;
    }
    for (unsigned channel = 0; channel < PINOUT_CHANNELS; ++channel) receiver_gpio[channel] = resolved[channel];
    swdio_pin = dio;
    swclk_pin = clock;
    routed_outputs = outputs;
    routed_policy = use_policy;
    open_harness_session = NULL;
    open_harness_mask = 0;
    return true;
}

static bool begin(probe_session *session, probe_swd_owner owner, uint64_t now, uint32_t half_period_us, bool jtag, uint32_t pio_hz) {
    if (lease.controller || !half_period_us || half_period_us > 1000) return false;
    backend = (probe_swd_backend){.release = idle_release};
    controller.backend = jtag ? &jtag_backend : &backend;
    if (jtag) {
        if (!probe_jtag_lease_acquire(&lease, &controller, session, owner, now, jtag_pins)) return false;
        if (!probe_jtag_pio_begin(session, pio_hz ? pio_hz : 500000u / half_period_us, jtag_pins)) {
            probe_swd_lease_reset(&lease);
            return false;
        }
    } else {
        if (!probe_swd_lease_acquire_pins(&lease, &controller, session, owner, now, swdio_pin, swclk_pin)) return false;
        if (!probe_swd_pio_begin(session, swdio_pin, swclk_pin,
                                 pio_hz ? pio_hz : 500000u / half_period_us, &backend)) {
            probe_swd_lease_reset(&lease);
            return false;
        }
    }
    active_half_period_us = half_period_us;
    active_pio_hz = pio_hz;
    jtag_active = jtag;
    return true;
}

bool probe_swd_master_swap_active(probe_session *session, uint64_t now) {
    if (jtag_active || lease.session != session || lease.owner != PROBE_SWD_OWNER_MASTER ||
        swdio_pin == swclk_pin) return false;
    uint8_t old_dio = swdio_pin, old_clk = swclk_pin;
    probe_swd_lease_reset(&lease);
    swdio_pin = old_clk;
    swclk_pin = old_dio;
    if (!begin(session, PROBE_SWD_OWNER_MASTER, now, active_half_period_us, false, active_pio_hz)) {
        swdio_pin = old_dio;
        swclk_pin = old_clk;
        begin(session, PROBE_SWD_OWNER_MASTER, now, active_half_period_us, false, active_pio_hz);
        return false;
    }
    return probe_swd_controller_select(&controller, PROBE_SWD_OWNER_MASTER) == PROBE_SWD_OK;
}

typedef struct {
    probe_session *session;
    uint64_t now;
} dap_context;

static bool dap_active(dap_context *context) {
    return lease.session == context->session && lease.owner == PROBE_SWD_OWNER_DAP &&
        !context->session->stopped && !probe_deadline_reached(context->session, context->now);
}

static bool connect_port(void *opaque, bool jtag) {
    dap_context *context = opaque;
    if (dap_active(context)) {
        if (jtag != jtag_active) return false;
        probe_renew(context->session, context->now);
        return true;
    }
    if (lease.controller || !probe_authorize_swd(context->session, 30000, context->now)) return false;
    if (!begin(context->session, PROBE_SWD_OWNER_DAP, context->now, 2, jtag, dap_clock_hz)) {
        probe_release(context->session);
        return false;
    }
    dap_config.match_mask = 0;
    context->session->dap_owned = true;
    return true;
}

static bool dap_connect(void *opaque) { return connect_port(opaque, false); }
static bool dap_jtag_connect(void *opaque) { return connect_port(opaque, true); }

static void dap_disconnect(void *opaque) {
    dap_context *context = opaque;
    if (lease.session == context->session && probe_swd_lease_release(&lease, PROBE_SWD_OWNER_DAP)) {
        probe_swd_pio_end();
        probe_jtag_pio_end();
        probe_release(context->session);
    }
}

static bool dap_clock(void *opaque, uint32_t hz) {
    dap_context *context = opaque;
    if (hz < 1000) return false;
    uint32_t swd_hz = hz > 5000000u ? 5000000u : hz;
    if (dap_active(context) && !(jtag_active ? probe_jtag_pio_set_clock(swd_hz) : probe_swd_pio_set_clock(swd_hz))) return false;
    dap_clock_hz = swd_hz;
    return true;
}

static bool dap_sequence(void *opaque, const uint8_t *bits, unsigned count) {
    dap_context *context = opaque;
    if (!dap_active(context)) return false;
    probe_renew(context->session, context->now);
    bool ok = true;
    if (!jtag_active && backend.write_bits) {
        for (unsigned offset = 0; offset < count && ok; offset += 32) {
            unsigned length = count - offset < 32 ? count - offset : 32;
            uint32_t word = 0;
            for (unsigned bit = 0; bit < length; ++bit)
                word |= (uint32_t)((bits[(offset + bit) / 8] >> ((offset + bit) % 8)) & 1u) << bit;
            ok = backend.write_bits(backend.context, word, length);
        }
    } else for (unsigned index = 0; index < count && ok; ++index)
        ok = jtag_active ? probe_jtag_pio_cycle(NULL, ((bits[index / 8] >> (index % 8)) & 1u) != 0, false, NULL) :
            backend.write_bit(backend.context, ((bits[index / 8] >> (index % 8)) & 1u) != 0);
    if (!jtag_active) backend.release(backend.context);
    return ok;
}

static bool dap_jtag_sequence(void *opaque, const uint8_t *input, size_t size, uint8_t *output, size_t *written) {
    dap_context *context = opaque;
    if (!dap_active(context) || !jtag_active) return false;
    probe_renew(context->session, context->now);
    return probe_jtag_sequences_batched(input, size, true, output, written, NULL, probe_jtag_pio_bits, NULL) == PROBE_JTAG_OK;
}

static probe_swd_result dap_transfer(void *opaque, bool ap, bool read, uint8_t address, uint32_t *value, unsigned attempts) {
    dap_context *context = opaque;
    if (!dap_active(context) || jtag_active) return PROBE_SWD_DENIED;
    probe_renew(context->session, context->now);
    return probe_swd_controller_transfer(&controller, PROBE_SWD_OWNER_DAP, ap, read, address, value, attempts);
}

static uint8_t dap_pins(void *opaque) {
    (void)opaque;
    return probe_swd_pio_pin_levels(jtag_active ? jtag_pins[0] : swdio_pin, jtag_active ? jtag_pins[1] : swclk_pin);
}

size_t probe_swd_dap_command(probe_session *session, uint8_t packet[PROBE_DAP_SIZE], size_t size,
                             const char *serial, uint64_t now, bool allow_jtag, bool allow_swd) {
    dap_context context = {session, now};
    const probe_dap_io dap = {&context, allow_swd ? dap_connect : NULL, dap_disconnect, dap_clock, dap_sequence,
                              dap_transfer, dap_pins, &dap_config, allow_jtag ? dap_jtag_connect : NULL, dap_jtag_sequence};
    return probe_dap_reply(packet, size, serial, &dap);
}

static probe_swd_result transfer(const uint8_t *item, uint32_t *value) {
    unsigned attempts = 3;
    probe_swd_result result;
    do {
        result = probe_swd_controller_transfer(&controller, PROBE_SWD_OWNER_MASTER,
                    item[0] != 0, item[1] != 0, item[2], value, 1);
        if (result == PROBE_SWD_NO_RESPONSE) ++transfer_counts[PROBE_SWD_BAD_ACK];
        else if ((unsigned)result < 8) ++transfer_counts[result];
    } while (result == PROBE_SWD_WAIT && --attempts);
    return result;
}

void probe_swd_master_reset(void) {
    probe_swd_lease_reset(&lease);
    probe_swd_pio_end();
    probe_jtag_pio_end();
    open_harness_session = NULL;
    open_harness_mask = 0;
}

bool probe_swd_master_open_harness(probe_session *session, uint32_t mask) {
    if (!mask) {
        open_harness_session = NULL;
        open_harness_mask = 0;
        return true;
    }
    if (!session || lease.controller || (mask & ~routed_outputs)) return false;
    open_harness_session = session;
    open_harness_mask = mask;
    return true;
}

static bool memory_read32(uint32_t address, uint32_t *value) {
    return transfer((uint8_t[]){1, 0, 4}, &address) == PROBE_SWD_OK &&
           transfer((uint8_t[]){1, 1, 12}, value) == PROBE_SWD_OK &&
           transfer((uint8_t[]){0, 1, 12}, value) == PROBE_SWD_OK;
}

#ifdef PROBE_BLACKPILL
#include "pico.h"
#define PROBE_TIME_CRITICAL(fn) __not_in_flash_func(fn)
#else
#define PROBE_TIME_CRITICAL(fn) fn
#endif

bool PROBE_TIME_CRITICAL(probe_swd_master_encoder_lease)(probe_session *session, uint64_t now) {
    bool owned = (lease.session == session && lease.owner == PROBE_SWD_OWNER_MASTER && !jtag_active) ||
                 (open_harness_session == session && open_harness_mask != 0);
    return session && owned && !session->stopped && !session->dap_owned &&
           session->mode == PROBE_COOPERATIVE && !probe_deadline_reached(session, now);
}

static bool memory_prepare(void) {
    uint32_t select = 0, csw = 0x23000052u, value;
    return transfer((uint8_t[]){0, 0, 8}, &select) == PROBE_SWD_OK &&
           transfer((uint8_t[]){1, 0, 0}, &csw) == PROBE_SWD_OK &&
           transfer((uint8_t[]){0, 1, 12}, &value) == PROBE_SWD_OK;
}

static bool receiver_read(void *context, uint32_t address, uint32_t *value) {
    (void)context;
    return memory_read32(address, value);
}

// Only explicit receiver policies or an active open-harness grant can authorize autonomous output.
bool PROBE_TIME_CRITICAL(probe_swd_master_stream_grant)(probe_session *session, uint32_t mask) {
    if (open_harness_session == session && mask && !(mask & ~open_harness_mask)) return true;
    return routed_policy && lease.session == session && mask && !(mask & ~routed_outputs);
}

bool probe_swd_master_routed_inputs(probe_session *session, uint32_t mask, uint64_t now) {
    uint32_t chip, flash, locks[2], modes[4];
    if (!mask || (mask & ~routed_outputs) || !probe_swd_master_encoder_lease(session, now)) return false;
    if (open_harness_session == session && !(mask & ~open_harness_mask)) return true;
    if (!memory_prepare()) return false;
    if (routed_policy) return probe_receiver_policy_check(&receiver_policy, mask, receiver_read, NULL);
    if (
        !memory_read32(0xe0042000u, &chip) || (chip & 0xfffu) != 0x410u ||
        !memory_read32(0x40022010u, &flash) || !(flash & 0x80u) ||
        !memory_read32(0x40010818u, &locks[0]) || !memory_read32(0x40010c18u, &locks[1]) ||
        !memory_read32(0x40010800u, &modes[0]) || !memory_read32(0x40010804u, &modes[1]) ||
        !memory_read32(0x40010c00u, &modes[2]) || !memory_read32(0x40010c04u, &modes[3])) return false;
    for (unsigned channel = 0; channel < PINOUT_CHANNELS; ++channel) {
        if (!(mask & (1u << channel))) continue;
        unsigned gpio_index = receiver_gpio[channel], port = gpio_index / 16u, pin = gpio_index % 16u;
        uint32_t lock = 0x10000u | (1u << pin);
        uint32_t mode = (modes[2u * port + pin / 8u] >> (4u * (pin % 8u))) & 15u;
        if ((locks[port] & lock) != lock || (mode != 4u && mode != 8u)) return false;
    }
    return true;
}

bool probe_swd_master_encoder_inputs(probe_session *session, uint32_t mask, uint64_t now) {
    uint32_t lock_a, lock_b, crl_a, crl_b, flash;
    return mask && !(mask & ~PROBE_PROFILE_A_ENCODER_MASK) &&
           probe_swd_master_encoder_lease(session, now) && memory_prepare() &&
           memory_read32(0x40010818u, &lock_a) && memory_read32(0x40010c18u, &lock_b) &&
           memory_read32(0x40010800u, &crl_a) && memory_read32(0x40010c00u, &crl_b) &&
           memory_read32(0x40022010u, &flash) && (flash & 0x80u) &&
           probe_profile_a_encoder_receivers(mask, lock_a, lock_b, crl_a, crl_b);
}

static bool locked_receivers(probe_session *session, uint32_t mask, uint64_t now, bool legacy_all) {
    if (!probe_swd_master_encoder_lease(session, now) || !memory_prepare()) return false;
    uint32_t lock_a, lock_b, modes[4], flash;
    return memory_read32(0x40010818u, &lock_a) && memory_read32(0x40010c18u, &lock_b) &&
           probe_profile_a_inputs_locked(legacy_all ? UINT32_C(0xffff) : mask, lock_a, lock_b) &&
           (legacy_all || (memory_read32(0x40022010u, &flash) && (flash & 0x80u))) &&
           memory_read32(0x40010800u, &modes[0]) && memory_read32(0x40010804u, &modes[1]) &&
           memory_read32(0x40010c00u, &modes[2]) && memory_read32(0x40010c04u, &modes[3]) &&
           probe_profile_a_receivers_valid(mask, modes[0], modes[1], modes[2], modes[3], legacy_all);
}

bool probe_swd_master_locked_inputs(probe_session *session, uint32_t mask, uint64_t now) {
    return locked_receivers(session, mask, now, true);
}

bool probe_swd_master_locked_digital_inputs(probe_session *session, uint32_t mask, uint64_t now) {
    return locked_receivers(session, mask, now, false);
}

uint16_t probe_swd_master_command(probe_session *session, const probe_packet *request,
                                  uint8_t *data, uint32_t *size, uint64_t now) {
    if (request->command == CMD_SWD_BEGIN || request->command == CMD_JTAG_BEGIN) {
        uint32_t half_period_us = request->size == 8 ? probe_get32(request->payload + 4) : 2;
        uint32_t pio_hz = request->size == 12 ? probe_get32(request->payload + 8) : 0;
        if (!begin(session, PROBE_SWD_OWNER_MASTER, now, half_period_us, request->command == CMD_JTAG_BEGIN, pio_hz)) return STATUS_CONFLICT;
        for (unsigned index = 0; index < 8; ++index) transfer_counts[index] = 0;
        return 0;
    }
    if (lease.session != session || lease.owner != PROBE_SWD_OWNER_MASTER ||
        session->mode != PROBE_COOPERATIVE || session->stopped || probe_deadline_reached(session, now)) return STATUS_DENIED;
    if (request->command == CMD_JTAG_SEQUENCE) {
        if (!jtag_active) return STATUS_DENIED;
        size_t written = 62;
        probe_jtag_result result = probe_jtag_sequences_batched(request->payload, request->size, false,
            data, &written, NULL, probe_jtag_pio_bits, NULL);
        *size = (uint32_t)written;
        if (result == PROBE_JTAG_OK) probe_renew(session, now);
        return result == PROBE_JTAG_OK ? 0 : result == PROBE_JTAG_INVALID ? STATUS_INVALID : STATUS_DENIED;
    }
    if (jtag_active) return STATUS_DENIED;
    if (request->command == CMD_SWD_CLOCK) {
        return probe_swd_pio_set_clock(probe_get32(request->payload)) ? 0 : STATUS_CONFLICT;
    }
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
        result = request->size == 4
            ? probe_swd_controller_select_v2(&controller, PROBE_SWD_OWNER_MASTER, probe_get32(request->payload))
            : probe_swd_controller_select(&controller, PROBE_SWD_OWNER_MASTER);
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
