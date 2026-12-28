#include "pico/stdlib.h"
#include "pico/bootrom.h"
#include "pico/unique_id.h"
#include "hardware/irq.h"
#include "hardware/watchdog.h"
#include "hardware/uart.h"
#include "tusb.h"

#include "board/onboard.h"
#include "analyzer/capture.h"
#include "diagnostics/internal.h"
#include "protocol/dispatch.h"
#include "safety/progress_watchdog.h"
#include "usb/dap.h"
#include "swio/ardulink.h"
#include "swio/wch.h"
#include "swio/rvswd.h"
#include "icp/nuvoton.h"
#if PROBE_RUNTIME_PINOUT
#include "board/fixture_flash.h"
#include "usb/tunnel_pio.h"
#endif
#if PROBE_PROFILE_CONNECTED
#include "analyzer/cnc_run.h"
#include "analyzer/stimulus.h"
#include "scheduler/motion_rp2350.h"
#include "swd/master.h"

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

#endif

#include "macro/runtime.h"

enum { MASTER, TUNNEL, EVENT_SHORT = 1, EVENT_STOP = 2, EVENT_EXPIRY = 3, EVENT_STIMULUS = 4 };
static void quiesce(probe_resources *resources);
static size_t cpu_activity(uint8_t *data);
#if PROBE_RUNTIME_PINOUT
static bool uart_reset(uint8_t pin, const uint8_t *preamble, size_t count, uint16_t settle_us);
static bool sample_inputs(uint32_t mask, uint32_t *levels);
static bool passive_reset_line(uint8_t pin, bool require_high) {
    uint8_t status[2];
    return board_gpio_status(pin, status) && status[0] == GPIO_FUNC_SIO &&
           (status[1] & 0x7eu) == 0x10u && (!require_high || (status[1] & 1u));
}

static bool open_drain_reset(uint8_t pin, bool loader) {
    enum { BOOT_PIN = 13 };
    if (!passive_reset_line(pin, true) || (loader && !passive_reset_line(BOOT_PIN, false))) return false;
    if (loader) {
        gpio_put(BOOT_PIN, false);
        gpio_set_dir(BOOT_PIN, GPIO_OUT);
    }
    gpio_put(pin, false);
    gpio_set_dir(pin, GPIO_OUT);
    busy_wait_us_32(1000);
    gpio_set_dir(pin, GPIO_IN);
    if (loader) {
        busy_wait_us_32(20000);
        gpio_set_dir(BOOT_PIN, GPIO_IN);
    }
    return true;
}
#endif

static probe_state state = {.gpio_status = board_gpio_status,
                            .internal_test = probe_internal_test,
                            .platform_report = probe_platform_report,
                            .cpu_activity = cpu_activity,
                            .capture_command = probe_capture_command,
                            .quiesce = quiesce,
                            .macro_command = probe_macro_command,
                            .macro_active = probe_macro_active,
                            .swio_command = probe_wch_swio_command,
                            .rvswd_command = probe_wch_rvswd_command,
                            .icp_command = probe_nuvoton_icp_command
#if PROBE_RUNTIME_PINOUT
                            ,
                            .runtime_pinout = true,
                            .open_drain_reset = open_drain_reset,
                            .uart_reset = uart_reset,
                            .sample_inputs = sample_inputs,
                            .pinout_routes = probe_swd_master_routes,
                            .jtag_routes = probe_jtag_master_routes,
                            .set_receiver_policy = probe_swd_master_receiver_policy,
                            .pinout_swdio = 16,
                            .pinout_swclk = 17,
                            .auto_swap_pins = true,
                            .save_fixture = probe_fixture_flash_save,
                            .debug_interfaces = PROBE_DEBUG_MASTER | PROBE_DEBUG_DAP | PROBE_DEBUG_JTAG
#endif
#if PROBE_PROFILE_CONNECTED
                            ,
                            .swd_command = probe_swd_master_command,
                            .swd_swap_active = probe_swd_master_swap_active,
                            .open_harness_grant = probe_swd_master_open_harness,
                            .gpio_io = &gpio_receiver
#if PROBE_RUNTIME_PINOUT
                            ,
                            .gpio_drive_batch = probe_stimulus_batch,
                            .stimulus_command = probe_stimulus_command,
                            .stimulus_active = probe_stimulus_active,
                            .stimulus_cancel = probe_stimulus_cancel
#endif
#if !PROBE_RUNTIME_PINOUT
                            ,
                            .gpio_drive_batch = probe_stimulus_batch,
                            .stimulus_command = probe_stimulus_command,
                            .stimulus_active = probe_stimulus_active,
                            .stimulus_cancel = probe_stimulus_cancel,
                            .cnc_command = probe_cnc_command,
                            .cnc_active = probe_cnc_active,
                            .cnc_cancel = probe_cnc_cancel,
                            .motion_command = probe_motion_command,
                            .motion_active = probe_motion_running
#endif
#endif
};
static probe_rx rx;
static uint8_t tx[PROBE_MAX_FRAME];
static size_t tx_size, tx_offset;
static uint8_t ingress[256];
static size_t ingress_size, ingress_offset;
static uint8_t pending_events;
static uint64_t event_times[EVENT_STIMULUS];
static uint32_t stimulus_event_id;
static uint16_t stimulus_event_result;
static bool master_was_connected;
static uint64_t bootsel_deadline;
static bool bootsel_ack_sent;
static bool reboot_application;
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

#if PROBE_RUNTIME_PINOUT
enum { TUNNEL_UART_OWNER = 22, TUNNEL_UART_IDLE_MS = 30000 };
static struct {
    uart_inst_t *uart;
    probe_pio_dma engine;
    cdc_line_coding_t line;
    uint8_t tx, rx;
    bool reopen_required;
} tunnel_uart;

static bool tunnel_uart_active(void) {
    return tunnel_uart.uart || tunnel_uart.engine.pio;
}

static bool sample_inputs(uint32_t mask, uint32_t *levels) {
    if (!board_data_inputs_valid(mask)) return false;
    for (unsigned pin = 0; pin < PROBE_BOARD_DATA_GPIO_COUNT; ++pin) {
        if (mask & (1u << pin)) gpio_set_input_enabled(pin, false);
    }
    // Let weak external pulls settle without RP2350 input leakage (E9).
    busy_wait_us_32(500);
    for (unsigned pin = 0; pin < PROBE_BOARD_DATA_GPIO_COUNT; ++pin) {
        if (mask & (1u << pin)) gpio_set_input_enabled(pin, true);
    }
    busy_wait_us_32(2);
    *levels = board_data_read() & mask;
    return true;
}

static bool uart_reset(uint8_t pin, const uint8_t *preamble, size_t count, uint16_t settle_us) {
    if (!tunnel_uart_active() || !passive_reset_line(pin, true) ||
        !tud_cdc_n_connected(TUNNEL) || tud_cdc_n_available(TUNNEL)) return false;
    uart_inst_t *uart = tunnel_uart.uart;
    probe_pio_dma *engine = &tunnel_uart.engine;
    if (uart ? (uart_get_hw(uart)->fr & UART_UARTFR_BUSY_BITS) :
               !pio_sm_is_tx_fifo_empty(engine->pio, engine->sms[0])) return false;
    gpio_put(pin, false);
    gpio_set_dir(pin, GPIO_OUT);
    busy_wait_us_32(8000);
    gpio_set_dir(pin, GPIO_IN);
    if (settle_us) busy_wait_us_32(settle_us);
    // Both transmit FIFOs have space for the entire bounded preamble.
    for (size_t i = 0; i < count; ++i) {
        if (uart) uart_get_hw(uart)->dr = preamble[i];
        else tunnel_pio_write(engine, &tunnel_uart.line, preamble[i]);
    }
    return true;
}

static void tunnel_uart_close(void) {
    if (!tunnel_uart_active()) return;
    gpio_set_oeover(tunnel_uart.tx, GPIO_OVERRIDE_LOW);
    gpio_init(tunnel_uart.tx);
    gpio_init(tunnel_uart.rx);
    gpio_disable_pulls(tunnel_uart.tx);
    gpio_disable_pulls(tunnel_uart.rx);
    if (tunnel_uart.uart) {
        uart_deinit(tunnel_uart.uart);
        probe_release_resources(&state.session.resources, TUNNEL_UART_OWNER);
    } else {
        probe_pio_dma_release(&state.session.resources, &tunnel_uart.engine);
    }
    if (state.session.tunnel_owned) tunnel_uart.reopen_required = true;
    tunnel_uart.uart = NULL;
}

static bool tunnel_uart_begin(uint8_t tx, uint8_t rx, const cdc_line_coding_t *line, bool explicit_route, uint64_t now) {
    if (tunnel_uart.reopen_required) return false;
    bool own_session = explicit_route && state.session.mode == PROBE_REPLAY;
    if (own_session && !probe_authorize(&state.session, PROBE_OBSERVE, TUNNEL_UART_IDLE_MS, now)) return false;
    if (!board_uart_pair(tx, rx)) {
        if (!tunnel_pio_begin(&state.session.resources, &tunnel_uart.engine, TUNNEL_UART_OWNER, tx, rx, line)) {
            if (own_session) probe_release_preserving_resources(&state.session);
            return false;
        }
        if (own_session) state.session.tunnel_owned = true;
        tunnel_uart.line = *line;
        tunnel_uart.tx = tx;
        tunnel_uart.rx = rx;
        return true;
    }
    unsigned unit = board_uart_unit(tx);
    const probe_claim claims[] = {{RES_UART, unit, true}, {RES_GPIO, tx, true}, {RES_GPIO, rx, true}};
    if (!probe_claim_resources(&state.session.resources, TUNNEL_UART_OWNER, claims, 3)) {
        if (own_session) probe_release_preserving_resources(&state.session);
        return false;
    }
    if (own_session) state.session.tunnel_owned = true;
    uart_inst_t *uart = UART_INSTANCE(unit);
    // Route the receiver first, then enable TX after its idle level is set.
    gpio_set_function(rx, UART_FUNCSEL_NUM(uart, rx));
    uart_init(uart, line->bit_rate);
    uart_set_format(uart, line->data_bits, line->stop_bits == 2 ? 2 : 1,
                    line->parity == 1 ? UART_PARITY_ODD : line->parity == 2 ? UART_PARITY_EVEN : UART_PARITY_NONE);
    gpio_set_function(tx, UART_FUNCSEL_NUM(uart, tx));
    tunnel_uart.uart = uart;
    tunnel_uart.line = *line;
    tunnel_uart.tx = tx;
    tunnel_uart.rx = rx;
    return true;
}

static bool tunnel_uart_service(void) {
    bool explicit_route = state.uart_enabled;
    bool legacy_esp = !explicit_route && state.session.mode == PROBE_OBSERVE && !state.pinout_outputs &&
        !memcmp(state.pinout, "esp01-uart", sizeof "esp01-uart") &&
        probe_get16(state.pinout + PINOUT_NAME_BYTES + 2 * 10) == 4 &&
        probe_get16(state.pinout + PINOUT_NAME_BYTES + 2 * 11) == 8;
    if ((!explicit_route && !legacy_esp) || state.session.loopback) return false;
    if (!tud_cdc_n_connected(TUNNEL) || state.session.stopped || state.session.dap_owned ||
        (state.session.mode != PROBE_OBSERVE && state.session.mode != PROBE_REPLAY)) {
        tunnel_uart_close();
        return true;
    }
    cdc_line_coding_t line;
    tud_cdc_n_get_line_coding(TUNNEL, &line);
    if (line.bit_rate < 1200 || line.bit_rate > 1000000 || line.stop_bits == 1 ||
        line.stop_bits > 2 || line.parity > 2 || line.data_bits < 5 || line.data_bits > 8) {
        if (state.session.tunnel_owned) probe_release_state(&state);
        else tunnel_uart_close();
        return true;
    }
    uint64_t now = time_us_64();
    if (!tunnel_uart_active() && !tunnel_uart_begin(explicit_route ? state.uart_tx : 10,
            explicit_route ? state.uart_rx : 11, &line, explicit_route, now)) return true;
    uart_inst_t *uart = tunnel_uart.uart;
    probe_pio_dma *engine = &tunnel_uart.engine;
    if (memcmp(&line, &tunnel_uart.line, sizeof line)) {
        if (uart) {
            uart_set_baudrate(uart, line.bit_rate);
            uart_set_format(uart, line.data_bits, line.stop_bits == 2 ? 2 : 1,
                            line.parity == 1 ? UART_PARITY_ODD : line.parity == 2 ? UART_PARITY_EVEN : UART_PARITY_NONE);
        } else {
            tunnel_pio_configure(engine, tunnel_uart.tx, tunnel_uart.rx, &line);
        }
        tunnel_uart.line = line;
    }
    bool activity = false;
    for (unsigned i = 0; i < 32 && tud_cdc_n_write_available(TUNNEL); ++i) {
        uint8_t byte;
        if (uart) {
            if (!uart_is_readable(uart)) break;
            byte = (uint8_t)uart_get_hw(uart)->dr;
        } else {
            if (pio_sm_is_rx_fifo_empty(engine->pio, engine->sms[1])) break;
            if (!tunnel_pio_read(engine, &line, &byte)) continue;
        }
        tud_cdc_n_write(TUNNEL, &byte, 1);
        activity = true;
    }
    tud_cdc_n_write_flush(TUNNEL);
    for (unsigned i = 0; i < 32; ++i) {
        if (uart ? !uart_is_writable(uart) : pio_sm_is_tx_fifo_full(engine->pio, engine->sms[0])) break;
        uint8_t byte;
        if (!tud_cdc_n_read(TUNNEL, &byte, 1)) break;
        if (uart) uart_get_hw(uart)->dr = byte;
        else tunnel_pio_write(engine, &line, byte);
        activity = true;
    }
    if (activity) {
        if (state.session.tunnel_owned) probe_renew(&state.session, now);
        board_activity_pulse(now);
    }
    return true;
}
#endif

static bool peripheral_active(void) {
    if (state.session.dap_owned || state.session.loopback || probe_macro_active()) return true;
#if PROBE_PROFILE_CONNECTED
    if (probe_stimulus_active() || probe_cnc_active() || probe_motion_running()) return true;
#endif
#if PROBE_RUNTIME_PINOUT
    if (tunnel_uart_active()) return true;
#endif
    for (size_t i = 0; i < PROBE_RESOURCE_SLOTS; ++i) {
        if (state.session.resources.driver[i] || state.session.resources.observers[i]) return true;
    }
    return false;
}

static void quiesce(probe_resources *resources) {
#if PROBE_RUNTIME_PINOUT
    tunnel_uart_close();
#endif
    probe_macro_cancel(resources);
    probe_ardulink_reset();
    probe_wch_swio_release(resources);
    probe_wch_rvswd_release(resources);
    probe_nuvoton_icp_release(resources);
#if PROBE_PROFILE_CONNECTED
    probe_motion_cancel();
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
    if (usb_unmounted || (!state.session.dap_owned && !state.session.tunnel_owned)) {
        probe_release_state(&state);
    } else if (state.session.dap_owned) {
        probe_macro_cancel(&state.session.resources);
    }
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
#if PROBE_RUNTIME_PINOUT
    tunnel_uart.reopen_required = false;
#endif
    master_was_connected = false;
}

void tud_cdc_line_state_cb(uint8_t interface, bool dtr, bool rts) {
    (void)rts;
    if (!dtr && interface == MASTER) {
        master_closed(false);
        master_was_connected = false;
    } else if (!dtr && interface == TUNNEL) {
        if (state.session.tunnel_owned) probe_release_state(&state);
        else probe_ardulink_reset();
#if PROBE_RUNTIME_PINOUT
        tunnel_uart_close();
        tunnel_uart.reopen_required = false;
#endif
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
    static probe_reply reply;
    const unsigned urgent = (1u << (EVENT_STOP - 1)) | (1u << (EVENT_EXPIRY - 1)) | (1u << (EVENT_STIMULUS - 1));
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
                bool loopback = state.session.loopback;
                bool stopped = state.session.stopped;
                if ((request.command >= CMD_SWD_BEGIN && request.command <= CMD_SWD_CLOCK) ||
                    (request.command >= CMD_JTAG_BEGIN && request.command <= CMD_JTAG_SEQUENCE)) {
                    board_activity_pulse(now);
                }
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
                if (reply.enter_bootsel || reply.reboot) {
                    reboot_application = reply.reboot;
                    bootsel_deadline = time_us_64() + 2000000;
                }
                tx_size = probe_encode(&reply.packet, tx);
                tx_offset = 0;
                break;
            }
        }
    }
    if (!bootsel_deadline && tx_offset == tx_size && pending_events) {
        static const unsigned priority[] = {EVENT_STOP, EVENT_EXPIRY, EVENT_STIMULUS, EVENT_SHORT};
        for (size_t index = 0; index < sizeof(priority) / sizeof(priority[0]); ++index) {
            unsigned kind = priority[index];
            if (!(pending_events & (1u << (kind - 1)))) {
                continue;
            }
            uint8_t data[15] = {(uint8_t)kind};
            uint64_t time = event_times[kind - 1];
            probe_put32(data + 1, (uint32_t)time);
            probe_put32(data + 5, (uint32_t)(time >> 32));
            uint32_t size = 9;
            if (kind == EVENT_STIMULUS) {
                probe_put32(data + 9, stimulus_event_id);
                probe_put16(data + 13, stimulus_event_result);
                size = sizeof(data);
            }
            probe_packet packet = {PROBE_VERSION, PROBE_EVENT, CMD_EVENT, 0, size, data};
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

#if PROBE_HIL_EXPERIMENTAL
#include "hil/module_runtime.h"
static void module_tunnel(void) {
    module_fifo *rx = &instance.rx, *tx = &instance.tx;
    instance.context.connected = tud_cdc_n_connected(TUNNEL);
    if (!instance.context.connected) {
        rx->count = tx->count = 0;
        discard_tunnel();
        return;
    }
    uint32_t tail = (rx->first + rx->count) % sizeof rx->bytes;
    uint32_t room = sizeof rx->bytes - rx->count;
    if (room > sizeof rx->bytes - tail) room = sizeof rx->bytes - tail;
    if (room) rx->count += tud_cdc_n_read(TUNNEL, rx->bytes + tail, room);
    if (tx->count) {
        uint32_t n = sizeof tx->bytes - tx->first;
        if (n > tx->count) n = tx->count;
        n = tud_cdc_n_write(TUNNEL, tx->bytes + tx->first, n);
        tx->first = (tx->first + n) % sizeof tx->bytes;
        tx->count -= n;
        tud_cdc_n_write_flush(TUNNEL);
    }
}
#endif

static void tunnel_service(void) {
    if (!state.session.loopback && state.debug_protocol == PROBE_DEBUG_WCH &&
        (state.debug_interfaces & PROBE_DEBUG_ARDULINK)) {
        if (!bootsel_deadline && probe_ardulink_service(&state, TUNNEL, time_us_64())) {
            board_activity_pulse(time_us_64());
        }
        return;
    }
#if PROBE_RUNTIME_PINOUT
    if (!bootsel_deadline && tunnel_uart_service()) return;
#endif
#if PROBE_HIL_EXPERIMENTAL
    static bool routed;
    bool route = probe_macro_hil_active() && instance.initialized && (instance.services.features & MODULE_TUNNEL);
    if (route != routed) discard_tunnel();
    routed = route;
    if (route) {
        module_tunnel();
        return;
    }
#endif
    if (!state.session.loopback || !tud_cdc_n_connected(TUNNEL)) {
        tud_cdc_n_read_flush(TUNNEL);
        return;
    }
    uint8_t bytes[64];
    uint32_t space = tud_cdc_n_write_available(TUNNEL);
    uint32_t count = tud_cdc_n_read(TUNNEL, bytes, space < sizeof(bytes) ? space : sizeof(bytes));
    if (count) {
        board_activity_pulse(time_us_64());
        tud_cdc_n_write(TUNNEL, bytes, count);
        tud_cdc_n_write_flush(TUNNEL);
    }
}

static void dap_service(void) {
#if PROBE_HIL_EXPERIMENTAL
    if (probe_macro_hil_active()) return;
#endif
#if PROBE_PROFILE_CONNECTED
    if (probe_stimulus_active() || probe_cnc_active() || probe_motion_running()) return;
#endif
    if (tud_vendor_write_available() >= PROBE_DAP_SIZE && tud_vendor_available()) {
        uint8_t packet[PROBE_DAP_SIZE];
        uint32_t size = tud_vendor_read(packet, sizeof(packet));
    #if PROBE_PROFILE_CONNECTED
        size_t reply;
        if (!state.runtime_pinout || ((state.debug_protocol == PROBE_DEBUG_ARM || state.debug_protocol == PROBE_DEBUG_JTAG_ONLY) &&
                                     (state.debug_interfaces & PROBE_DEBUG_DAP))) {
            reply = probe_swd_dap_command(&state.session, packet, size, serial, time_us_64(),
                !state.runtime_pinout || (state.debug_interfaces & PROBE_DEBUG_JTAG), state.debug_protocol != PROBE_DEBUG_JTAG_ONLY);
        } else reply = probe_dap_reply(packet, size, serial, NULL);
    #else
        size_t reply = probe_dap_reply(packet, size, serial, NULL);
    #endif
        if (reply) {
            board_activity_pulse(time_us_64());
            tud_vendor_write(packet, (uint32_t)reply);
            tud_vendor_write_flush();
        }
    }
}

enum { DRIVE_WATCHDOG_MS = 20 };
#if PROBE_SYSTEM_WATCHDOG
enum { WATCHDOG_MS = 1000, WATCHDOG_CHECK_US = 100000,
       PROGRESS_BOOT = 1, PROGRESS_USB, PROGRESS_CAPTURE, PROGRESS_MASTER, PROGRESS_WORKER, PROGRESS_DRIVE };
static const uint32_t watchdog_marker = UINT32_C(0x43505744);
static uint64_t watchdog_deadline, watchdog_next_check;
static unsigned watchdog_challenge;
static bool watchdog_waiting, watchdog_drive;

static void watchdog_mark(unsigned progress) {
    if (!state.recovery_only && !watchdog_drive) watchdog_hw->scratch[1] = progress;
}

static void watchdog_feed_progress(uint64_t now) {
    watchdog_enable(WATCHDOG_MS, false);
    watchdog_deadline = now + WATCHDOG_MS * 1000u;
    watchdog_next_check = now + WATCHDOG_CHECK_US;
}

static void watchdog_start(void) {
    state.reset_reason = watchdog_hw->reason;
    state.recovery_only = watchdog_enable_caused_reboot() && watchdog_hw->scratch[0] == watchdog_marker;
    if (state.recovery_only) {
        state.reset_progress = watchdog_hw->scratch[1];
        state.session.stopped = true;
    } else {
        watchdog_hw->scratch[0] = watchdog_marker;
        watchdog_mark(PROGRESS_BOOT);
    }
    watchdog_feed_progress(time_us_64());
}

static void watchdog_service_progress(uint64_t now) {
    if (now >= watchdog_deadline || now < watchdog_next_check) return;
    if (state.recovery_only) {
        watchdog_feed_progress(now);
    } else if (!watchdog_waiting) {
        watchdog_waiting = true;
        watchdog_mark(PROGRESS_WORKER);
        probe_core_worker_challenge(++watchdog_challenge);
    } else if (probe_core_worker_answered(watchdog_challenge)) {
        watchdog_waiting = false;
        if (watchdog_drive) {
            // Keep the short drive watchdog. Only the main loop plus a worker
            // acknowledgement can extend the independent progress deadline.
            watchdog_deadline = now + WATCHDOG_MS * 1000u;
            watchdog_next_check = now + WATCHDOG_CHECK_US;
        } else watchdog_feed_progress(now);
    } else {
        watchdog_mark(PROGRESS_WORKER);
    }
}
#endif

bool probe_watchdog_begin_drive(void) {
#if PROBE_SYSTEM_WATCHDOG
    uint64_t now = time_us_64();
    if (watchdog_drive || now >= watchdog_deadline || watchdog_deadline - now < DRIVE_WATCHDOG_MS * 1000u) return false;
    watchdog_mark(PROGRESS_DRIVE);
    watchdog_drive = true;
#endif
    watchdog_enable(DRIVE_WATCHDOG_MS, false);
    return true;
}

bool __not_in_flash_func(probe_watchdog_progress_drive)(void) {
#if PROBE_SYSTEM_WATCHDOG
    uint64_t now = time_us_64();
    if (!watchdog_drive || now >= watchdog_deadline || watchdog_deadline - now < DRIVE_WATCHDOG_MS * 1000u) return false;
#endif
    watchdog_update();
    return true;
}

void probe_watchdog_end_drive(bool passive) {
    if (!passive) return;
#if PROBE_SYSTEM_WATCHDOG
    uint64_t now = time_us_64();
    if (now >= watchdog_deadline || watchdog_deadline - now < 1000u) return;
    watchdog_enable((uint32_t)((watchdog_deadline - now) / 1000u), false);
    watchdog_drive = false;
#else
    watchdog_disable();
#endif
}

int main(void) {
    board_init();
#if PROBE_RUNTIME_PINOUT
    static uint8_t saved[PROBE_FIXTURE_MAX_BYTES];
    size_t saved_size;
    if (!probe_fixture_flash_load(saved, &saved_size) ||
        (saved_size && !probe_fixture_restore(&state, saved, saved_size))) {
        const uint8_t disabled[PROBE_FIXTURE_V1_HEADER_BYTES] = {1, PROBE_DEBUG_NONE, 0, PROBE_NO_PIN, PROBE_NO_PIN};
        probe_fixture_restore(&state, disabled, sizeof disabled);
    }
#endif
#if PROBE_SYSTEM_WATCHDOG
    watchdog_start();
#endif
    probe_macro_init();
#if PROBE_PROFILE_CONNECTED
    probe_motion_set_macro(probe_macro_motion_identity, probe_macro_motion_invoke);
#endif
    if (!state.recovery_only) probe_internal_init();
    pico_get_unique_board_id_string(serial, sizeof(serial));
    if (!tusb_init()) {
        for (;;) {
            tight_loop_contents();
        }
    }
    // Keep USB below real-time safety cutoff alarms (0x00) and PIO/DMA IRQs (0x80).
    irq_set_priority(USBCTRL_IRQ, 0xc0);
    for (;;) {
    #if PROBE_HIL_EXPERIMENTAL
        if (probe_macro_hil_imminent(time_us_64())) {
            probe_macro_service(&state.session.resources, time_us_64());
            continue;
        }
    #endif
    #if PROBE_SYSTEM_WATCHDOG
        watchdog_mark(PROGRESS_USB);
    #endif
        bool usb_ready = tud_task_event_ready();
        uint32_t start = usb_ready ? time_us_32() : 0;
        tud_task();
        if (usb_ready) core_usb_busy_us += time_us_32() - start;
        if (bootsel_ack_sent) {
            if (reboot_application) watchdog_reboot(0, 0, 0);
            else reset_usb_boot(0, 0);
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
        unsigned action = board_service(now, connected, board_led_due(now) ? peripheral_active() : false, state.session.stopped);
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
    #if PROBE_SYSTEM_WATCHDOG
        watchdog_mark(PROGRESS_CAPTURE);
    #endif
        probe_timing_service(&state.timing, time_us_64());
        probe_capture_service(&state.session.resources);
        probe_macro_service(&state.session.resources, time_us_64());
    #if PROBE_PROFILE_CONNECTED
        probe_motion_service();
        probe_cnc_service(time_us_64());
        probe_stimulus_service(time_us_64());
        if (probe_stimulus_take_completion(&stimulus_event_id, &stimulus_event_result) && connected)
            signal_event(EVENT_STIMULUS, time_us_64());
    #endif
        if (connected) {
    #if PROBE_SYSTEM_WATCHDOG
            watchdog_mark(PROGRESS_MASTER);
    #endif
            bool ready = (tx_offset < tx_size && tud_cdc_n_write_available(MASTER)) ||
                (tx_offset == tx_size && !bootsel_deadline &&
                 (pending_events || ingress_offset < ingress_size || tud_cdc_n_available(MASTER)));
            start = ready ? time_us_32() : 0;
            master_service(time_us_64());
            if (ready) core_usb_busy_us += time_us_32() - start;
        }
        if (tud_mounted() && !state.recovery_only) {
            bool ready = tud_cdc_n_available(TUNNEL) || tud_vendor_available();
            start = ready ? time_us_32() : 0;
            tunnel_service();
            dap_service();
            if (ready) core_usb_busy_us += time_us_32() - start;
        }
        #if PROBE_SYSTEM_WATCHDOG
            watchdog_service_progress(time_us_64());
        #endif
    }
}
