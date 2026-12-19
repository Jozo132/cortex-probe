#include "scheduler/edge_capture.h"
#include "board/onboard.h"
#include "protocol/dispatch.h"
#include "resource/pio_dma.h"
#include "scheduler/io_pulse.h"
#include "hardware/clocks.h"
#include "hardware/structs/pio.h"
#include "pico/time.h"
#include "io_edges.pio.h"

enum { EDGE_CAPTURE_OWNER = 14 };
static struct {
    probe_session *session;
    probe_pio_dma engine;
    uint64_t deadline;
    probe_mode mode;
    uint8_t count, next;
    bool known[EDGE_CAPTURE_LIMIT], levels[EDGE_CAPTURE_LIMIT];
} capture;

void probe_edge_capture_stop(void) {
    if (!capture.session) return;
    probe_pio_dma_release(&capture.session->resources, &capture.engine);
    capture.session = NULL;
}

static uint16_t start(probe_session *session, const uint8_t *pins, uint8_t count, uint64_t deadline, bool stream) {
    if (!session || !pins || !count || count > EDGE_CAPTURE_LIMIT) return STATUS_INVALID;
    if (capture.session) return STATUS_CONFLICT;
    uint64_t now = time_us_64();
    if ((session->mode != PROBE_OBSERVE && !(stream && session->mode == PROBE_COOPERATIVE)) || session->stopped || session->dap_owned ||
        probe_deadline_reached(session, now) || deadline <= now || deadline > session->deadline_us) return STATUS_DENIED;
    uint32_t mask = 0;
    probe_claim claims[EDGE_CAPTURE_LIMIT];
    for (uint8_t index = 0; index < count; ++index) {
        if (pins[index] >= PROBE_BOARD_DATA_GPIO_COUNT || (mask & (UINT32_C(1) << pins[index]))) return STATUS_INVALID;
        mask |= UINT32_C(1) << pins[index];
        claims[index] = (probe_claim){RES_GPIO, pins[index], false};
    }
    uint32_t clock = clock_get_hz(clk_sys);
    if (clock < 1000000 || clock % 1000000 || clock / 1000000 > 65535 || !board_data_inputs_valid(mask)) return STATUS_DENIED;
    if (!probe_pio_dma_claim(&session->resources, &capture.engine, EDGE_CAPTURE_OWNER,
                             &probe_io_timestamp_edges_program, count, 0, claims, count)) return STATUS_CONFLICT;
    capture.session = session;
    capture.mode = session->mode;
    // The existing PIO program stops after 2^32 four-cycle samples.
    // End streams conservatively before that point, even on quiet inputs.
    capture.deadline = stream ? now + 4ull * UINT32_MAX : deadline;
    capture.count = count;
    capture.next = 0;
    uint32_t sms = 0, stalls = 0;
    for (uint8_t index = 0; index < count; ++index) {
        uint sm = capture.engine.sms[index];
        capture.known[index] = capture.levels[index] = false;
        pio_sm_config config = probe_io_timestamp_edges_program_get_default_config(capture.engine.offset);
        sm_config_set_jmp_pin(&config, pins[index]);
        sm_config_set_fifo_join(&config, PIO_FIFO_JOIN_RX);
        sm_config_set_clkdiv_int_frac8(&config, clock / 1000000, 0);
        if (pio_sm_init(capture.engine.pio, sm, capture.engine.offset, &config)) {
            probe_edge_capture_stop();
            return STATUS_CONFLICT;
        }
        sms |= UINT32_C(1) << sm;
        stalls |= UINT32_C(1) << (PIO_FDEBUG_RXSTALL_LSB + sm);
    }
    capture.engine.pio->fdebug = stalls;
    if (time_us_64() >= deadline) {
        probe_edge_capture_stop();
        return STATUS_DENIED;
    }
    pio_enable_sm_mask_in_sync(capture.engine.pio, sms);
    return 0;
}

uint16_t probe_edge_capture_start(probe_session *session, const uint8_t *pins, uint8_t count, uint64_t deadline) {
    return start(session, pins, count, deadline, false);
}

uint16_t probe_edge_stream_start(probe_session *session, const uint8_t *pins, uint8_t count) {
    if (!session || time_us_64() > UINT64_MAX - 4ull * UINT32_MAX) return STATUS_INVALID;
    return start(session, pins, count, session->deadline_us, true);
}

uint8_t probe_edge_capture_next(uint32_t *endpoint, uint32_t *level, uint32_t *timestamp) {
    if (!timestamp) return EDGE_CAPTURE_EXPIRED;
    uint64_t wide;
    uint8_t status = probe_edge_stream_next(endpoint, level, &wide);
    if (status == EDGE_CAPTURE_EDGE || status == EDGE_CAPTURE_INITIAL) {
        if (wide > UINT32_MAX) return EDGE_CAPTURE_OVERFLOW;
        *timestamp = (uint32_t)wide;
    }
    return status;
}

uint8_t probe_edge_stream_next(uint32_t *endpoint, uint32_t *level, uint64_t *timestamp) {
    if (!capture.session || !endpoint || !level || !timestamp) return EDGE_CAPTURE_EXPIRED;
    uint64_t now = time_us_64();
    if (now >= capture.deadline || probe_deadline_reached(capture.session, now) || capture.session->stopped ||
        capture.session->dap_owned || capture.session->mode != capture.mode) return EDGE_CAPTURE_EXPIRED;
    for (uint8_t index = 0; index < capture.count; ++index)
        if (capture.engine.pio->fdebug & (UINT32_C(1) << (PIO_FDEBUG_RXSTALL_LSB + capture.engine.sms[index])))
            return EDGE_CAPTURE_OVERFLOW;
    for (uint8_t attempt = 0; attempt < capture.count; ++attempt) {
        uint8_t index = capture.next;
        capture.next = (uint8_t)((capture.next + 1u) % capture.count);
        uint sm = capture.engine.sms[index];
        if (pio_sm_is_rx_fifo_empty(capture.engine.pio, sm)) continue;
        uint32_t word = pio_sm_get(capture.engine.pio, sm);
        *endpoint = index + 1u;
        if (!capture.known[index]) {
            if (word > 1) return EDGE_CAPTURE_OVERFLOW;
            capture.known[index] = true;
            capture.levels[index] = word != 0;
            *level = word;
            *timestamp = 0;
            return EDGE_CAPTURE_INITIAL;
        }
        uint64_t stamp;
        if (!probe_io_decode_pio_edge(0, word, &stamp)) return EDGE_CAPTURE_OVERFLOW;
        capture.levels[index] = !capture.levels[index];
        *level = capture.levels[index];
        *timestamp = stamp;
        return EDGE_CAPTURE_EDGE;
    }
    return EDGE_CAPTURE_EMPTY;
}