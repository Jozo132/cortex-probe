#include "pico/stdlib.h"
#include "pico/bootrom.h"
#include "pico/unique_id.h"
#include "tusb.h"

#include "board/onboard.h"
#include "analyzer/capture.h"
#include "diagnostics/internal.h"
#include "protocol/dispatch.h"
#include "usb/dap.h"
#if PROBE_PROFILE_CONNECTED
#include "swd/master.h"
#include "hardware/watchdog.h"

static bool gpio_prepare_receiver(void *context, uint32_t mask) {
    (void)context;
    return board_data_prepare(mask) && board_data_inputs_valid(mask);
}

static bool gpio_release_receiver(void *context, uint32_t mask) {
    (void)context;
    return board_data_release(mask);
}

static uint32_t gpio_read_receiver(void *context) {
    (void)context;
    return board_data_read();
}

static const probe_gpio_io gpio_receiver = {
    .prepare = gpio_prepare_receiver, .release = gpio_release_receiver,
    .read = gpio_read_receiver,
};

static uint16_t gpio_drive_batch(probe_gpio_lease *lease, const probe_packet *request) {
    if (request->size < 8 || request->size > 132 || request->size % 2) return STATUS_INVALID;
    uint32_t mask = probe_get16(request->payload);
    uint32_t dwell = probe_get16(request->payload + 2);
    uint32_t count = (request->size - 4) / 2;
    if (!mask || (mask & ~lease->mask) || dwell < 40 || dwell > 2000 || count * dwell > 8000) return STATUS_INVALID;
    for (uint32_t index = 0; index < count; ++index) {
        if (probe_get16(request->payload + 4 + 2 * index) & ~mask) return STATUS_INVALID;
    }
    if (!board_data_inputs_valid(mask) || !probe_swd_master_locked_inputs(lease->session, mask, time_us_64()) ||
        !probe_gpio_service(lease, time_us_64())) return STATUS_DENIED;
    for (unsigned pin = 0; pin < 16; ++pin) {
        if (!(mask & (1u << pin))) continue;
        gpio_set_drive_strength(pin, GPIO_DRIVE_STRENGTH_2MA);
        gpio_set_slew_rate(pin, GPIO_SLEW_RATE_SLOW);
    }
    watchdog_enable(20, false);
    uint64_t start = time_us_64();
    bool ok = board_data_drive(mask, probe_get16(request->payload + 4));
    for (uint32_t index = 1; ok && index <= count; ++index) {
        uint64_t boundary = start + index * dwell;
        while (time_us_64() < boundary) tight_loop_contents();
        if (index == count) break;
        if (time_us_64() - boundary >= dwell / 4) {
            ok = false;
        } else {
            gpio_put_masked(mask, probe_get16(request->payload + 4 + 2 * index));
        }
    }
    if (!gpio_prepare_receiver(NULL, mask)) return STATUS_CONFLICT;
    watchdog_disable();
    return ok ? 0 : STATUS_CONFLICT;
}
#endif

enum { MASTER, TUNNEL, EVENT_SHORT = 1, EVENT_STOP = 2, EVENT_EXPIRY = 3 };
static void quiesce(probe_resources *resources);
static size_t cpu_activity(uint8_t *data);
static probe_state state = {.gpio_status = board_gpio_status,
    .internal_test = probe_internal_test, .platform_report = probe_platform_report,
    .cpu_activity = cpu_activity, .capture_command = probe_capture_command, .quiesce = quiesce
#if PROBE_PROFILE_CONNECTED
    , .swd_command = probe_swd_master_command, .gpio_io = &gpio_receiver, .gpio_drive_batch = gpio_drive_batch
#endif
};
static probe_rx rx;
static uint8_t tx[PROBE_MAX_FRAME];
static size_t tx_size, tx_offset;
static uint8_t ingress[256];
static size_t ingress_size, ingress_offset;
static uint8_t pending_events;
static uint64_t event_times[EVENT_EXPIRY];
static bool master_was_connected;
static uint64_t bootsel_deadline;
static bool bootsel_ack_sent;
static char serial[2 * PICO_UNIQUE_BOARD_ID_SIZE_BYTES + 1];
static uint32_t core_usb_busy_us;

static size_t cpu_activity(uint8_t *data) {
    uint64_t now = time_us_64();
    probe_put32(data, (uint32_t)now);
    probe_put32(data + 4, (uint32_t)(now >> 32));
    probe_put32(data + 8, core_usb_busy_us);
    probe_put32(data + 12, probe_core_worker_busy_us());
    return 16;
}

static void discard_tunnel(void) {
    tud_cdc_n_read_flush(TUNNEL);
    tud_cdc_n_write_clear(TUNNEL);
}

static void quiesce(probe_resources *resources) {
#if PROBE_PROFILE_CONNECTED
    probe_swd_master_reset();
#endif
    board_release_external();
    probe_capture_cancel(resources);
    discard_tunnel();
}

static void signal_event(unsigned event, uint64_t now) {
    pending_events |= (uint8_t)(1u << (event - 1));
    event_times[event - 1] = now;
}

static void master_closed(bool usb_unmounted) {
    if (usb_unmounted || !state.session.dap_owned) probe_release_state(&state);
    tud_cdc_n_read_flush(MASTER);
    tud_cdc_n_write_clear(MASTER);
    rx.used = 0;
    rx.discard = false;
    tx_offset = tx_size = 0;
    ingress_offset = ingress_size = 0;
    pending_events = 0;
    if (!bootsel_ack_sent) {
        bootsel_deadline = 0;
    }
}

void tud_umount_cb(void) {
    master_closed(true);
    master_was_connected = false;
}

void tud_cdc_line_state_cb(uint8_t interface, bool dtr, bool rts) {
    (void)rts;
    if (!dtr && interface == MASTER) {
        master_closed(false);
        master_was_connected = false;
    } else if (!dtr && interface == TUNNEL) {
        discard_tunnel();
    }
}

void tud_cdc_tx_complete_cb(uint8_t interface) {
    if (interface == MASTER && bootsel_deadline && time_us_64() < bootsel_deadline &&
        tx_offset == tx_size && tud_cdc_n_write_available(MASTER) == CFG_TUD_CDC_TX_BUFSIZE) {
        bootsel_ack_sent = true;
    }
}

static void master_service(uint64_t now) {
    const unsigned urgent = (1u << (EVENT_STOP - 1)) | (1u << (EVENT_EXPIRY - 1));
    if (!bootsel_deadline && tx_offset == tx_size && !(pending_events & urgent)) {
        if (ingress_offset == ingress_size) {
            ingress_size = tud_cdc_n_read(MASTER, ingress, sizeof(ingress));
            ingress_offset = 0;
        }
        while (ingress_offset < ingress_size) {
            probe_packet request;
            probe_rx_result received = probe_receive(&rx, ingress[ingress_offset++], &request);
            if (received == PROBE_RX_INVALID) {
                ++state.bad_frames;
            } else if (received == PROBE_RX_PACKET) {
                probe_reply reply;
                bool loopback = state.session.loopback;
                bool stopped = state.session.stopped;
                probe_dispatch(&state, &request, &reply, now);
                if (request.command == CMD_LOOPBACK && loopback != state.session.loopback) {
                    discard_tunnel();
                }
                if (!stopped && state.session.stopped) {
                    signal_event(EVENT_STOP, now);
                }
                if (reply.self_test) {
                    board_self_test(now);
                }
                if (reply.enter_bootsel) {
                    bootsel_deadline = time_us_64() + 2000000;
                }
                tx_size = probe_encode(&reply.packet, tx);
                tx_offset = 0;
                break;
            }
        }
    }
    if (!bootsel_deadline && tx_offset == tx_size && pending_events) {
        static const unsigned priority[] = {EVENT_STOP, EVENT_EXPIRY, EVENT_SHORT};
        for (size_t index = 0; index < sizeof(priority) / sizeof(priority[0]); ++index) {
            unsigned kind = priority[index];
            if (!(pending_events & (1u << (kind - 1)))) {
                continue;
            }
            uint8_t data[9] = {(uint8_t)kind};
            uint64_t time = event_times[kind - 1];
            probe_put32(data + 1, (uint32_t)time);
            probe_put32(data + 5, (uint32_t)(time >> 32));
            probe_packet packet = {PROBE_VERSION, PROBE_EVENT, CMD_EVENT, 0, sizeof(data), data};
            tx_size = probe_encode(&packet, tx);
            tx_offset = 0;
            pending_events &= (uint8_t)~(1u << (kind - 1));
            break;
        }
    }
    if (tx_offset < tx_size) {
        tx_offset += tud_cdc_n_write(MASTER, tx + tx_offset, (uint32_t)(tx_size - tx_offset));
        tud_cdc_n_write_flush(MASTER);
    }
}

static void tunnel_service(void) {
    if (!state.session.loopback || !tud_cdc_n_connected(TUNNEL)) {
        tud_cdc_n_read_flush(TUNNEL);
        return;
    }
    uint8_t bytes[64];
    uint32_t space = tud_cdc_n_write_available(TUNNEL);
    uint32_t count = tud_cdc_n_read(TUNNEL, bytes, space < sizeof(bytes) ? space : sizeof(bytes));
    if (count) {
        tud_cdc_n_write(TUNNEL, bytes, count);
        tud_cdc_n_write_flush(TUNNEL);
    }
}

static void dap_service(void) {
    if (tud_vendor_write_available() >= PROBE_DAP_SIZE && tud_vendor_available()) {
        uint8_t packet[PROBE_DAP_SIZE];
        uint32_t size = tud_vendor_read(packet, sizeof(packet));
    #if PROBE_PROFILE_CONNECTED
        size_t reply = probe_swd_dap_command(&state.session, packet, size, serial, time_us_64());
    #else
        size_t reply = probe_dap_reply(packet, size, serial, NULL);
    #endif
        if (reply) {
            tud_vendor_write(packet, (uint32_t)reply);
            tud_vendor_write_flush();
        }
    }
}

int main(void) {
    board_init();
    probe_internal_init();
    pico_get_unique_board_id_string(serial, sizeof(serial));
    if (!tusb_init()) {
        for (;;) {
            tight_loop_contents();
        }
    }
    for (;;) {
        bool usb_ready = tud_task_event_ready();
        uint32_t start = usb_ready ? time_us_32() : 0;
        tud_task();
        if (usb_ready) core_usb_busy_us += time_us_32() - start;
        if (bootsel_ack_sent) {
            reset_usb_boot(0, 0);
        }
        uint64_t now = time_us_64();
        if (bootsel_deadline && now >= bootsel_deadline) {
            master_closed(false);
        }
        bool connected = tud_cdc_n_connected(MASTER);
        if (master_was_connected && !connected) {
            master_closed(false);
        }
        master_was_connected = connected;
        if (probe_expire_state(&state, now)) {
            if (connected) {
                signal_event(EVENT_EXPIRY, now);
            }
        }
        unsigned action = board_service(now, connected, state.session.stopped);
        if (action == BOARD_LONG) {
            probe_emergency(&state);
            if (connected) {
                signal_event(EVENT_STOP, now);
            }
        } else if (action == BOARD_SHORT && !state.session.stopped) {
            ++state.button_presses;
            board_self_test(now);
            if (connected) {
                signal_event(EVENT_SHORT, now);
            }
        }
        probe_timing_service(&state.timing, time_us_64());
        probe_capture_service(&state.session.resources);
        if (connected) {
            bool ready = (tx_offset < tx_size && tud_cdc_n_write_available(MASTER)) ||
                (tx_offset == tx_size && !bootsel_deadline &&
                 (pending_events || ingress_offset < ingress_size || tud_cdc_n_available(MASTER)));
            start = ready ? time_us_32() : 0;
            master_service(time_us_64());
            if (ready) core_usb_busy_us += time_us_32() - start;
        }
        if (tud_mounted()) {
            bool ready = tud_cdc_n_available(TUNNEL) || tud_vendor_available();
            start = ready ? time_us_32() : 0;
            tunnel_service();
            dap_service();
            if (ready) core_usb_busy_us += time_us_32() - start;
        }
    }
}