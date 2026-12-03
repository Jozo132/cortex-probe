#include "capture.h"
#include "resource/pio_dma.h"

#include "hardware/clocks.h"
#include "hardware/dma.h"
#include "hardware/pio.h"
#include "pico/time.h"

enum { CAP_IDLE, CAP_RUNNING, CAP_DONE, CAP_OVERFLOW, CAP_TIMEOUT, CAP_OWNER = 3,
       CAP_SAMPLES = 4096, CAP_MAX_READ = 128 };

static struct {
    uint32_t samples[PROBE_CAPTURE_WORDS];
    uint64_t armed, deadline;
    uint32_t clock, divisor;
    uint16_t total, mask;
    uint8_t state, width;
    bool stall_test;
    probe_pio_dma lease;
    uint16_t code[9];
    pio_program_t program;
} capture;

static void release(probe_resources *resources) {
    capture.lease.pio->fdebug = UINT32_C(1) << (PIO_FDEBUG_RXSTALL_LSB + capture.lease.sms[0]);
    probe_pio_dma_release(resources, &capture.lease);
}

void probe_capture_cancel(probe_resources *resources) {
    if (capture.state == CAP_RUNNING) release(resources);
    capture.state = CAP_IDLE;
    capture.total = 0;
    capture.width = 0;
    capture.clock = capture.divisor = 0;
    capture.armed = 0;
}

void probe_capture_service(probe_resources *resources) {
    if (capture.state != CAP_RUNNING) return;
    uint32_t stall = UINT32_C(1) << (PIO_FDEBUG_RXSTALL_LSB + capture.lease.sms[0]);
    uint8_t next = CAP_RUNNING;
    if (capture.lease.pio->fdebug & stall) next = CAP_OVERFLOW;
    else if (!capture.stall_test && !dma_channel_is_busy(capture.lease.channels[0])) next = CAP_DONE;
    else if (time_us_64() >= capture.deadline) next = CAP_TIMEOUT;
    if (next != CAP_RUNNING) {
        release(resources);
        capture.state = next;
    }
}

static uint16_t start(probe_resources *resources, const probe_packet *request) {
    if (request->size != 10 && request->size != 11) return STATUS_INVALID;
    uint32_t hz = probe_get32(request->payload);
    uint16_t total = probe_get16(request->payload + 4);
    uint16_t mask = probe_get16(request->payload + 6);
    uint8_t mode = request->payload[8], pin = request->payload[9];
    uint8_t width = request->size == 11 ? request->payload[10] : 0;
    if (request->size == 11 && width != 1 && width != 2 && width != 4 && width != 8 && width != 16) return STATUS_INVALID;
    uint samples_per_word = width ? 32u / width : 1;
    uint words = (total + samples_per_word - 1) / samples_per_word;
    if (hz < 10000 || hz > 20000000 || !total || words > PROBE_CAPTURE_WORDS || !mask || mode > 5 ||
        (width ? (mode == 4 || (mask & ~((UINT32_C(1) << width) - 1))) : total > CAP_SAMPLES) ||
        (mode == 4 && total < 5) ||
        ((mode == 1 || mode == 2) ? pin > 15 : pin != 0)) return STATUS_INVALID;
    if (capture.state == CAP_RUNNING) return STATUS_CONFLICT;

    uint32_t clock = clock_get_hz(clk_sys);
    uint32_t divisor = (uint32_t)(((uint64_t)clock * 256 + hz) / (2 * hz));
    uint length = 0;
    capture.code[length++] = pio_encode_pull(false, true);
    capture.code[length++] = pio_encode_mov(pio_y, pio_osr);
    if (mode == 3 || mode == 4) capture.code[length++] = pio_encode_set(pio_x, 21);
    if (mode == 1 || mode == 2) {
        capture.code[length++] = pio_encode_wait_gpio(mode == 2, pin);
        capture.code[length++] = pio_encode_wait_gpio(mode == 1, pin);
    }
    uint loop = length;
    capture.code[length++] = pio_encode_in(mode == 5 ? pio_y : mode >= 3 ? pio_x : pio_pins, width ? width : 16);
    capture.code[length++] = pio_encode_jmp_y_dec(loop);
    capture.code[length] = pio_encode_jmp(length);
    length++;
    capture.program = (pio_program_t){.instructions = capture.code, .length = (uint8_t)length, .origin = -1};
    probe_claim claims[17] = {{RES_BUFFER, 0, true}};
    size_t used = 1;
    if (mode < 3) {
        uint8_t inputs = width ? width : 16;
        for (uint8_t input = 0; input < inputs; ++input) claims[used++] = (probe_claim){RES_GPIO, input, false};
        if ((mode == 1 || mode == 2) && pin >= inputs) claims[used++] = (probe_claim){RES_GPIO, pin, false};
    }
    if (!probe_pio_dma_claim(resources, &capture.lease, CAP_OWNER, &capture.program, 1, 1, claims, used)) return STATUS_CONFLICT;
    const probe_pio_dma *lease = &capture.lease;
    uint sm = lease->sms[0], channel = lease->channels[0];
    capture.total = total;
    capture.width = width;
    capture.mask = mask;
    capture.clock = clock;
    capture.divisor = divisor;
    capture.stall_test = mode == 4;
    pio_sm_config config = pio_get_default_sm_config();
    sm_config_set_in_pins(&config, 0);
    sm_config_set_in_shift(&config, width != 0, true, width ? 32 : 16);
    sm_config_set_wrap(&config, lease->offset, lease->offset + length - 1);
    sm_config_set_clkdiv_int_frac8(&config, divisor / 256, (uint8_t)divisor);
    pio_sm_init(lease->pio, sm, lease->offset, &config);
    lease->pio->fdebug = UINT32_C(1) << (PIO_FDEBUG_RXSTALL_LSB + sm);
    uint padded = words * samples_per_word;
    pio_sm_put(lease->pio, sm, padded - 1u);
    dma_channel_config dma = dma_channel_get_default_config(channel);
    channel_config_set_read_increment(&dma, false);
    channel_config_set_write_increment(&dma, true);
    channel_config_set_dreq(&dma, pio_get_dreq(lease->pio, sm, false));
    dma_channel_configure(channel, &dma, capture.samples, &lease->pio->rxf[sm], words, !capture.stall_test);
    capture.armed = time_us_64();
    capture.deadline = capture.armed + 1500000 + (width ? (uint64_t)padded * 1000000 / hz : 0);
    capture.state = CAP_RUNNING;
    pio_sm_set_enabled(lease->pio, sm, true);
    return 0;
}

static uint16_t sample_at(uint index) {
    uint shift = capture.width ? (index * capture.width) % 32 : 0;
    uint word = capture.width ? (index * capture.width) / 32 : index;
    return (uint16_t)(capture.samples[word] >> shift) & capture.mask;
}

uint16_t probe_capture_command(probe_resources *resources, const probe_packet *request,
                               uint8_t *reply, uint32_t *reply_size) {
    if (request->command == CMD_CAPTURE_START) return start(resources, request);
    if (request->command == CMD_CAPTURE_LIMITS) {
        if (request->size) return STATUS_INVALID;
        probe_put16(reply, PROBE_CAPTURE_WORDS);
        reply[2] = capture.width;
        *reply_size = 3;
    } else if (request->command == CMD_CAPTURE_PACKED_READ) {
        if (request->size != 4) return STATUS_INVALID;
        if (capture.state != CAP_DONE || !capture.width) return STATUS_CONFLICT;
        uint offset = probe_get16(request->payload), count = probe_get16(request->payload + 2);
        uint bits = (uint)capture.total * capture.width, words = (bits + 31) / 32;
        if (!count || count > 64 || offset >= words || count > words - offset) return STATUS_INVALID;
        uint32_t word_mask = 0;
        for (uint shift = 0; shift < 32; shift += capture.width) word_mask |= (uint32_t)capture.mask << shift;
        for (uint index = 0; index < count; ++index) {
            uint32_t word = capture.samples[offset + index] & word_mask;
            if (offset + index == words - 1 && bits % 32) word &= (UINT32_C(1) << (bits % 32)) - 1;
            probe_put32(reply + 4 * index, word);
        }
        *reply_size = count * 4;
    } else if (request->command == CMD_CAPTURE_RLE_READ) {
        if (request->size != 4) return STATUS_INVALID;
        if (capture.state != CAP_DONE) return STATUS_CONFLICT;
        uint offset = probe_get16(request->payload), max_runs = probe_get16(request->payload + 2);
        if (!max_runs || max_runs > 64 || offset >= capture.total) return STATUS_INVALID;
        uint limit = offset + 1024;
        if (limit > capture.total) limit = capture.total;
        uint runs = 0;
        while (offset < limit && runs < max_runs) {
            uint first = offset;
            uint16_t value = sample_at(offset++);
            while (offset < limit && sample_at(offset) == value) ++offset;
            probe_put16(reply + 2 + 4 * runs, (uint16_t)(offset - first));
            probe_put16(reply + 4 + 4 * runs, value);
            ++runs;
        }
        probe_put16(reply, (uint16_t)offset);
        *reply_size = 2 + 4 * runs;
    } else if (request->command == CMD_CAPTURE_READ) {
        if (request->size != 4) return STATUS_INVALID;
        uint16_t offset = probe_get16(request->payload), count = probe_get16(request->payload + 2);
        if (capture.state != CAP_DONE) return STATUS_CONFLICT;
        if (!count || count > CAP_MAX_READ || offset > capture.total || count > capture.total - offset) return STATUS_INVALID;
        for (uint16_t index = 0; index < count; ++index) {
            probe_put16(reply + index * 2, sample_at(offset + index));
        }
        *reply_size = count * 2u;
    } else if (request->size) {
        return STATUS_INVALID;
    } else if (request->command == CMD_CAPTURE_CANCEL) {
        probe_capture_cancel(resources);
    } else {
        reply[0] = capture.state;
        probe_put16(reply + 1, capture.total);
        probe_put32(reply + 3, capture.clock);
        probe_put32(reply + 7, capture.divisor);
        probe_put32(reply + 11, (uint32_t)capture.armed);
        probe_put32(reply + 15, (uint32_t)(capture.armed >> 32));
        *reply_size = 19;
    }
    return 0;
}