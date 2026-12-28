#include "analyzer/stimulus.h"

#include "board/onboard.h"
#include "hardware/clocks.h"
#include "hardware/dma.h"
#include "hardware/gpio.h"
#include "pico/time.h"
#include "protocol/dispatch.h"
#include "resource/pio_dma.h"
#include "safety/progress_watchdog.h"
#include "swd/master.h"

enum { STIMULUS_OWNER = 6, MAX_PATTERNS = 64, MAX_DRIVE_US = 8000 };
enum { TICK_HEADER = 6, MAX_TICK_PATTERNS = (PROBE_MAX_PAYLOAD - TICK_HEADER) / 4,
       TICK_CLOCK_CYCLES = 10, MIN_DWELL_TICKS = 7 };

enum { PATTERN_PULL = 4, PATTERN_WAIT = 7, PROGRAM_HALT = 12 };
static uint16_t code[PROGRAM_HALT + 1];
static const pio_program_t program = {.instructions = code, .length = sizeof code / sizeof code[0], .origin = -1};
static struct {
    probe_pio_dma engine;
    probe_resources *resources;
    uint32_t patterns[MAX_TICK_PATTERNS];
    uint32_t mask, tx_stall;
    uint64_t deadline;
    uint16_t result;
    uint32_t id;
    bool report, completion, hold;
} job;

bool probe_stimulus_active(void) {
    return job.engine.pio != NULL;
}

static void finish(uint16_t result) {
    bool passive = board_data_prepare(job.mask) && board_data_inputs_valid(job.mask);
    probe_pio_dma_release(job.resources, &job.engine);
    probe_watchdog_end_drive(passive);
    job.result = passive ? result : STATUS_CONFLICT;
    job.completion = job.report;
}

void probe_stimulus_cancel(void) {
    if (probe_stimulus_active()) finish(STATUS_DENIED);
}

void probe_stimulus_service(uint64_t now) {
    if (!probe_stimulus_active()) return;
    PIO pio = job.engine.pio;
    if (!pio_sm_is_rx_fifo_empty(pio, job.engine.sms[0])) {
        bool done = !(pio->fdebug & job.tx_stall) && !dma_channel_is_busy(job.engine.channels[0]);
        finish(done ? 0 : STATUS_CONFLICT);
    } else if (now >= job.deadline || (job.hold && !probe_watchdog_progress_drive())) {
        finish(STATUS_CONFLICT);
    }
}

bool probe_stimulus_take_completion(uint32_t *id, uint16_t *result) {
    if (!job.completion) return false;
    job.completion = false;
    *id = job.id;
    *result = job.result;
    return true;
}

static uint16_t start(probe_gpio_lease *lease, uint32_t mask, uint32_t count, uint32_t duration, bool report,
                      uint32_t divisor) {
    const uint16_t instructions[] = {
        pio_encode_pull(false, true), pio_encode_mov(pio_y, pio_osr),
        pio_encode_pull(false, true), pio_encode_out(pio_pindirs, 16),
        pio_encode_pull(false, true), pio_encode_out(pio_pins, 16), pio_encode_out(pio_x, 16),
        pio_encode_jmp_x_dec(PATTERN_WAIT), pio_encode_jmp_y_dec(PATTERN_PULL),
        pio_encode_mov(pio_osr, pio_null), pio_encode_out(pio_pindirs, 16), pio_encode_push(false, true),
        pio_encode_jmp(PROGRAM_HALT),
    };
    if (!probe_gpio_service(lease, time_us_64())) return STATUS_DENIED;
    for (unsigned index = 0; index < sizeof code / sizeof code[0]; ++index) code[index] = instructions[index];
    job.resources = &lease->session->resources;
    if (!probe_pio_dma_claim(job.resources, &job.engine, STIMULUS_OWNER, &program, 1, 1, NULL, 0)) return STATUS_CONFLICT;
    PIO pio = job.engine.pio;
    uint sm = job.engine.sms[0], channel = job.engine.channels[0];
    pio_sm_config config = pio_get_default_sm_config();
    sm_config_set_out_pins(&config, 0, 16);
    sm_config_set_out_shift(&config, true, false, 32);
    sm_config_set_wrap(&config, job.engine.offset, job.engine.offset + PROGRAM_HALT);
    sm_config_set_clkdiv_int_frac8(&config, divisor / 256, (uint8_t)divisor);
    pio_sm_init(pio, sm, job.engine.offset, &config);
    pio_sm_set_pindirs_with_mask(pio, sm, 0, mask);
    pio_sm_set_pins_with_mask(pio, sm, job.patterns[0] & mask, mask);
    job.tx_stall = UINT32_C(1) << (PIO_FDEBUG_TXSTALL_LSB + sm);
    pio->fdebug = job.tx_stall;
    pio_sm_put(pio, sm, count - 1);
    pio_sm_put(pio, sm, mask);
    dma_channel_config dma = dma_channel_get_default_config(channel);
    channel_config_set_transfer_data_size(&dma, DMA_SIZE_32);
    channel_config_set_read_increment(&dma, true);
    channel_config_set_write_increment(&dma, false);
    channel_config_set_dreq(&dma, pio_get_dreq(pio, sm, true));
    dma_channel_configure(channel, &dma, &pio->txf[sm], job.patterns, count, true);

        if (board_data_inputs_valid(mask) &&
    #if PROBE_RUNTIME_PINOUT
        probe_swd_master_routed_inputs(lease->session, mask, time_us_64()) &&
    #else
        probe_swd_master_locked_inputs(lease->session, mask, time_us_64()) &&
    #endif
        probe_gpio_service(lease, time_us_64()) && probe_watchdog_begin_drive()) {
        for (unsigned pin = 0; pin < 16; ++pin) {
            if (!(mask & (UINT32_C(1) << pin))) continue;
            gpio_set_drive_strength(pin, GPIO_DRIVE_STRENGTH_2MA);
            gpio_set_slew_rate(pin, GPIO_SLEW_RATE_SLOW);
            pio_gpio_init(pio, pin);
        }
        job.mask = mask;
        job.hold = duration > MAX_DRIVE_US;
        job.deadline = time_us_64() + duration + (job.hold ? 1500u : 250u);
        job.report = report;
        if (report && !++job.id) ++job.id;
        pio_sm_set_enabled(pio, sm, true);
        return 0;
    }
    probe_pio_dma_release(job.resources, &job.engine);
    return STATUS_DENIED;
}

static uint16_t submit(probe_gpio_lease *lease, const probe_packet *request, bool asynchronous) {
    if (probe_stimulus_active() || job.completion) return STATUS_CONFLICT;
    uint32_t stride = asynchronous ? 4u : 2u;
    if (request->size < 8 || (request->size - 4u) % stride) return STATUS_INVALID;
    uint32_t mask = probe_get16(request->payload);
    if (!mask || (mask & ~lease->mask)) return STATUS_INVALID;
    if (!probe_gpio_service(lease, time_us_64())) return STATUS_DENIED;
    uint32_t header = probe_get16(request->payload + 2);
    uint32_t events = (request->size - 4u) / stride;
    uint32_t repeats = asynchronous ? header : 1u;
    if (!repeats || repeats > MAX_PATTERNS / events) return STATUS_INVALID;
    uint32_t count = events * repeats, duration = 0;
    for (uint32_t index = 0; index < count; ++index) {
        const uint8_t *event = request->payload + 4 + stride * (index % events);
        uint32_t value = probe_get16(event);
        uint32_t dwell = asynchronous ? probe_get16(event + 2) : header;
        if ((value & ~mask) || dwell < 40 || dwell > 2000) return STATUS_INVALID;
        duration += dwell;
        uint32_t overhead = index == count - 1 ? 7 : 5;
        job.patterns[index] = value | ((dwell - overhead) << 16);
    }
    if (duration > MAX_DRIVE_US) return STATUS_INVALID;
    uint32_t divisor = (uint32_t)(((uint64_t)clock_get_hz(clk_sys) * 256u + 500000u) / 1000000u);
    return start(lease, mask, count, duration, asynchronous, divisor);
}

static uint16_t submit_ticks(probe_gpio_lease *lease, const probe_packet *request) {
    if (probe_stimulus_active() || job.completion) return STATUS_CONFLICT;
    if (request->size < TICK_HEADER + 4u || (request->size - TICK_HEADER) % 4u) return STATUS_INVALID;
    uint32_t count = (request->size - TICK_HEADER) / 4u;
    uint32_t mask = probe_get16(request->payload), clock = clock_get_hz(clk_sys);
    if (!clock || probe_get32(request->payload + 2) != clock || count > MAX_TICK_PATTERNS ||
        !mask || (mask & ~lease->mask)) return STATUS_INVALID;
    uint32_t ticks = 0;
    for (uint32_t index = 0; index < count; ++index) {
        const uint8_t *event = request->payload + TICK_HEADER + 4u * index;
        uint32_t value = probe_get16(event), dwell = probe_get16(event + 2);
        if ((value & ~mask) || dwell < MIN_DWELL_TICKS) return STATUS_INVALID;
        ticks += dwell;
        uint32_t overhead = index == 0 ? 7u : 5u;
        job.patterns[index] = value | ((dwell - overhead) << 16);
    }
    uint64_t duration = ((uint64_t)ticks * TICK_CLOCK_CYCLES * 1000000u + clock - 1u) / clock;
    if (duration > MAX_DRIVE_US) return STATUS_INVALID;
    return start(lease, mask, count, (uint32_t)duration, true, TICK_CLOCK_CYCLES * 256u);
}

// A single low pattern at 10 kHz. Preload low before enabling output.
// PIO drops direction independently of USB and the servicing core.
static uint16_t hold_low(probe_gpio_lease *lease, const probe_packet *request) {
    if (probe_stimulus_active() || job.completion) return STATUS_CONFLICT;
    if (request->size != 4) return STATUS_INVALID;
    uint32_t mask = probe_get16(request->payload), ms = probe_get16(request->payload + 2);
    if (!mask || (mask & (mask - 1)) || ms < 10 || ms > 6000) return STATUS_INVALID;
    uint64_t now = time_us_64();
    if (!probe_gpio_service(lease, now) || lease->mask != mask || lease->outputs ||
        !(lease->io->read(lease->io->context) & mask) ||
        lease->session->deadline_us < now + ms * 1000u + 2000u) return STATUS_DENIED;
    uint32_t clock = clock_get_hz(clk_sys);
    if (!clock || clock % 10000u || clock / 10000u > 65535u) return STATUS_UNSUPPORTED;
    // Seven ticks from direction enable to release in addition to the X countdown.
    job.patterns[0] = (ms * 10u - 7u) << 16;
    return start(lease, mask, 1, ms * 1000u, true, (clock / 10000u) * 256u);
}

uint16_t probe_stimulus_command(probe_gpio_lease *lease, const probe_packet *request, uint8_t *data, uint32_t *size) {
    switch (request->command) {
        case CMD_STIMULUS_HOLD_LOW:
        case CMD_STIMULUS_START:
        case CMD_STIMULUS_TICKS: {
            uint16_t status = request->command == CMD_STIMULUS_HOLD_LOW ? hold_low(lease, request) :
                request->command == CMD_STIMULUS_TICKS ? submit_ticks(lease, request) :
                submit(lease, request, true);
            if (status) return status;
            probe_put32(data, job.id);
            *size = 4;
            return 0;
        }
        case CMD_STIMULUS_LIMITS:
            if (request->size) return STATUS_INVALID;
            probe_put32(data, clock_get_hz(clk_sys));
            probe_put16(data + 4, TICK_CLOCK_CYCLES);
            probe_put16(data + 6, MIN_DWELL_TICKS);
            probe_put16(data + 8, MAX_TICK_PATTERNS);
            probe_put16(data + 10, MAX_DRIVE_US);
            *size = 12;
            return 0;
        case CMD_STIMULUS_STATUS:
        case CMD_STIMULUS_CANCEL:
            if (request->size != 4 || !probe_get32(request->payload)) return STATUS_INVALID;
            if (probe_get32(request->payload) != job.id || !job.report) return STATUS_DENIED;
            if (request->command == CMD_STIMULUS_CANCEL) probe_stimulus_cancel();
            probe_put16(data, probe_stimulus_active() ? 1u : 0u);
            probe_put16(data + 2, probe_stimulus_active() ? 0u : job.result);
            *size = 4;
            return 0;
        default: return STATUS_UNSUPPORTED;
    }
}

uint16_t probe_stimulus_batch(probe_gpio_lease *lease, const probe_packet *request) {
    uint16_t status = submit(lease, request, false);
    if (status) return status;
    while (probe_stimulus_active()) probe_stimulus_service(time_us_64());
    return job.result;
}