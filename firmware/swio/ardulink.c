#include "ardulink.h"

#include "swio/wch.h"
#include "tusb.h"

enum { LINK_WATCHDOG_MS = 30000, FRAME_TIMEOUT_US = 250000 };

static uint8_t request[6];
static size_t used;
static uint64_t frame_deadline;

void probe_ardulink_reset(void) {
    used = 0;
    frame_deadline = 0;
}

static bool begin(probe_state *state, uint64_t now) {
    probe_session *session = &state->session;
    if (session->swio_tunnel_owned) return true;
    if (session->dap_owned || !probe_authorize_swd(session, LINK_WATCHDOG_MS, now)) return false;
    uint32_t registers[3];
    if (probe_wch_swio_begin(&session->resources, state->pinout_swdio, registers)) {
        probe_release_state(state);
        return false;
    }
    session->swio_tunnel_owned = true;
    return true;
}

static size_t execute(probe_state *state, uint64_t now, uint8_t reply[4]) {
    probe_session *session = &state->session;
    reply[0] = '+';
    switch (request[0]) {
        case '?':
            return 1;
        case 'p':
            if (begin(state, now)) probe_renew(session, now);
            else reply[0] = '-';
            return 1;
        case 'P':
            if (session->swio_tunnel_owned) probe_release_state(state);
            return 1;
        case 'r':
        case 'w': {
            bool write = request[0] == 'w';
            uint32_t value = write ? probe_get32(request + 2) : 0;
            uint16_t status = session->swio_tunnel_owned ?
                probe_wch_swio_transfer(write, request[1], &value) : STATUS_DENIED;
            if (status) {
                if (status == STATUS_SWIO_TIMEOUT) probe_release_state(state);
                // Ardulink reads have no error byte. Let the client time out.
                reply[0] = '-';
                return write ? 1 : 0;
            }
            probe_renew(session, now);
            if (write) return 1;
            probe_put32(reply, value);
            return 4;
        }
        default:
            reply[0] = '-';
            return 1;
    }
}

bool probe_ardulink_service(probe_state *state, uint8_t interface, uint64_t now) {
    if (used && now >= frame_deadline) {
        probe_ardulink_reset();
        tud_cdc_n_read_flush(interface);
    }
    if (!tud_cdc_n_connected(interface) || tud_cdc_n_write_available(interface) < 4) return false;

    // Execute at most one command before returning to USB and emergency service.
    while (tud_cdc_n_available(interface)) {
        int32_t byte = tud_cdc_n_read_char(interface);
        if (byte < 0) return false;
        request[used++] = (uint8_t)byte;
        frame_deadline = now + FRAME_TIMEOUT_US;
        size_t length = request[0] == 'w' ? 6 : request[0] == 'r' ? 2 : 1;
        if (used < length) continue;

        probe_ardulink_reset();
        uint8_t reply[4];
        size_t count = execute(state, now, reply);
        if (count) {
            tud_cdc_n_write(interface, reply, (uint32_t)count);
            tud_cdc_n_write_flush(interface);
        }
        return count != 0;
    }
    return false;
}
