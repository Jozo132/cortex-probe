#include "analyzer/stimulus.h"

#include "board/onboard.h"
#include "hardware/clocks.h"
#include "hardware/dma.h"
#include "hardware/gpio.h"
#include "hardware/watchdog.h"
#include "pico/time.h"
#include "resource/pio_dma.h"
#include "swd/master.h"

enum { STIMULUS_OWNER = 6, MAX_PATTERNS = 64, MAX_DRIVE_US = 8000, WATCHDOG_MS = 20 };

uint16_t probe_stimulus_batch(probe_gpio_lease *lease, const probe_packet *request) {
    if (request->size < 8 || request->size > 4 + 2 * MAX_PATTERNS || request->size % 2) return STATUS_INVALID;
    uint32_t mask = probe_get16(request->payload);
    uint32_t dwell = probe_get16(request->payload + 2);
    uint32_t count = (request->size - 4) / 2;
    if (!mask || (mask & ~lease->mask) || dwell < 40 || dwell > 2000 || count * dwell > MAX_DRIVE_US) return STATUS_INVALID;
    uint32_t patterns[MAX_PATTERNS];
    for (uint32_t index = 0; index < count; ++index) {
        uint32_t value = probe_get16(request->payload + 4 + 2 * index);
        if (value & ~mask) return STATUS_INVALID;
        uint32_t overhead = index == count - 1 ? 7 : 5;
        patterns[index] = value | ((dwell - overhead) << 16);
    }
    enum { PATTERN_PULL = 4, PATTERN_WAIT = 7, PROGRAM_HALT = 12 };
    const uint16_t code[] = {
        pio_encode_pull(false, true), pio_encode_mov(pio_y, pio_osr),
        pio_encode_pull(false, true), pio_encode_out(pio_pindirs, 16),
        pio_encode_pull(false, true), pio_encode_out(pio_pins, 16), pio_encode_out(pio_x, 16),
        pio_encode_jmp_x_dec(PATTERN_WAIT), pio_encode_jmp_y_dec(PATTERN_PULL),
        pio_encode_mov(pio_osr, pio_null), pio_encode_out(pio_pindirs, 16), pio_encode_push(false, true),
        pio_encode_jmp(PROGRAM_HALT),
    };
    const pio_program_t program = {.instructions = code, .length = sizeof code / sizeof code[0], .origin = -1};
    probe_resources *resources = &lease->session->resources;
    probe_pio_dma engine = {0};
    if (!probe_pio_dma_claim(resources, &engine, STIMULUS_OWNER, &program, 1, 1, NULL, 0)) return STATUS_CONFLICT;
    uint16_t status = STATUS_DENIED;
    PIO pio = engine.pio;
    uint sm = engine.sms[0], channel = engine.channels[0];
    uint32_t divisor = (uint32_t)(((uint64_t)clock_get_hz(clk_sys) * 256u + 500000u) / 1000000u);
    pio_sm_config config = pio_get_default_sm_config();
    sm_config_set_out_pins(&config, 0, 16);
    sm_config_set_out_shift(&config, true, false, 32);
    sm_config_set_wrap(&config, engine.offset, engine.offset + PROGRAM_HALT);
    sm_config_set_clkdiv_int_frac8(&config, divisor / 256, (uint8_t)divisor);
    pio_sm_init(pio, sm, engine.offset, &config);
    pio_sm_set_pindirs_with_mask(pio, sm, 0, 0xffffu);
    pio_sm_set_pins_with_mask(pio, sm, patterns[0] & mask, mask);
    uint32_t tx_stall = UINT32_C(1) << (PIO_FDEBUG_TXSTALL_LSB + sm);
    pio->fdebug = tx_stall;
    pio_sm_put(pio, sm, count - 1);
    pio_sm_put(pio, sm, mask);
    dma_channel_config dma = dma_channel_get_default_config(channel);
    channel_config_set_transfer_data_size(&dma, DMA_SIZE_32);
    channel_config_set_read_increment(&dma, true);
    channel_config_set_write_increment(&dma, false);
    channel_config_set_dreq(&dma, pio_get_dreq(pio, sm, true));
    dma_channel_configure(channel, &dma, &pio->txf[sm], patterns, count, true);

    if (board_data_inputs_valid(mask) && probe_swd_master_locked_inputs(lease->session, mask, time_us_64()) &&
        probe_gpio_service(lease, time_us_64())) {
        watchdog_enable(WATCHDOG_MS, false);
        for (unsigned pin = 0; pin < 16; ++pin) {
            if (!(mask & (UINT32_C(1) << pin))) continue;
            gpio_set_drive_strength(pin, GPIO_DRIVE_STRENGTH_2MA);
            gpio_set_slew_rate(pin, GPIO_SLEW_RATE_SLOW);
            pio_gpio_init(pio, pin);
        }
        uint64_t deadline = time_us_64() + count * dwell + 250u;
        pio_sm_set_enabled(pio, sm, true);
        while (pio_sm_is_rx_fifo_empty(pio, sm) && time_us_64() < deadline) tight_loop_contents();
        bool done = !pio_sm_is_rx_fifo_empty(pio, sm) && !(pio->fdebug & tx_stall) && !dma_channel_is_busy(channel);
        bool passive = board_data_prepare(mask) && board_data_inputs_valid(mask);
        if (passive) watchdog_disable();
        status = done && passive ? 0 : STATUS_CONFLICT;
    }
    probe_pio_dma_release(resources, &engine);
    return status;
}