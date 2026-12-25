#include "rvswd.h"

#include "hardware/clocks.h"
#include "pico/stdlib.h"
#include "resource/pio_dma.h"
#include "rvswd.pio.h"

enum {
    RVSWD_OWNER = 25,
    // PIO clock: 12 MHz -> with BIT_DELAY=2 (3 cycles/half-period), SWCLK = 2 MHz.
    RVSWD_PIO_HZ = 12000000,
    RVSWD_RESET_CLOCKS = 100,
    RVSWD_TIMEOUT_US = 1000,
    DM_CONTROL = 0x10,
    DM_STATUS = 0x11,
    DM_HARTINFO = 0x12
};

static probe_pio_dma engine;
static uint8_t dio_pin;
static uint8_t clk_pin;

static inline bool pio_put_timed(uint32_t word) {
    PIO pio = engine.pio;
    uint sm = engine.sms[0];
    uint64_t deadline = time_us_64() + RVSWD_TIMEOUT_US;
    while (pio_sm_is_tx_fifo_full(pio, sm)) {
        if (time_us_64() >= deadline) return false;
        tight_loop_contents();
    }
    pio_sm_put(pio, sm, word);
    return true;
}

static inline bool pio_get_timed(uint32_t *word) {
    PIO pio = engine.pio;
    uint sm = engine.sms[0];
    uint64_t deadline = time_us_64() + RVSWD_TIMEOUT_US;
    while (pio_sm_is_rx_fifo_empty(pio, sm)) {
        if (time_us_64() >= deadline) return false;
        tight_loop_contents();
    }
    *word = pio_sm_get(pio, sm);
    return true;
}

static inline bool rvswd_cmd(uint rel_pc, uint bit_count, bool out_en) {
    uint count = bit_count ? bit_count - 1u : 0u;
    uint32_t pc = (uint32_t)(engine.offset + rel_pc) & 0x1fu;
    uint32_t cmd = ((count & 0xffu) << 24) | ((out_en ? 1u : 0u) << 23) | (pc << 18);
    return pio_put_timed(cmd);
}

static inline bool rvswd_write_bits(uint32_t data, uint bit_count) {
    if (bit_count < 32) data <<= (32u - bit_count);
    return rvswd_cmd(probe_wch_rvswd_offset_write_bits, bit_count, true) &&
           pio_put_timed(data);
}

static inline bool rvswd_read_bits(uint bit_count, uint32_t *out) {
    return rvswd_cmd(probe_wch_rvswd_offset_read_bits, bit_count, false) &&
           pio_get_timed(out);
}

static bool rvswd_transfer_raw(bool write, uint8_t address, uint32_t *value) {
    uint32_t hdr = ((uint32_t)(address & 0x7fu) << 1) | (write ? 1u : 0u);
    uint32_t hdr_parity = (uint32_t)__builtin_parity(hdr);
    uint32_t hdr9 = (hdr << 1) | hdr_parity;

    if (!rvswd_cmd(probe_wch_rvswd_offset_start, 1, true) ||
        !rvswd_write_bits(hdr9, 9) ||
        !rvswd_write_bits(0x15u, 5)) { // turnaround 1,0,1,0,1
        return false;
    }

    bool ok = true;
    if (write) {
        uint32_t wdata = *value;
        uint32_t dpar = (uint32_t)__builtin_parity(wdata);
        if (!rvswd_write_bits(wdata, 32) || !rvswd_write_bits(dpar, 1)) return false;
    } else {
        uint32_t rdata = 0, rpar = 0;
        if (!rvswd_read_bits(32, &rdata) || !rvswd_read_bits(1, &rpar)) return false;
        ok = ((uint32_t)__builtin_parity(rdata) == (rpar & 1u));
        if (ok) *value = rdata;
    }

    if (!rvswd_write_bits(0x17u, 5) || // trailer 1,0,1,1,1
        !rvswd_cmd(probe_wch_rvswd_offset_stop, 1, true)) {
        return false;
    }
    return ok;
}

void probe_wch_rvswd_release(probe_resources *resources) {
    if (!engine.pio) return;
    gpio_set_oeover(dio_pin, GPIO_OVERRIDE_LOW);
    gpio_set_oeover(clk_pin, GPIO_OVERRIDE_LOW);
    gpio_init(dio_pin);
    gpio_init(clk_pin);
    gpio_disable_pulls(dio_pin);
    gpio_disable_pulls(clk_pin);
    probe_pio_dma_release(resources, &engine);
}

uint16_t probe_wch_rvswd_begin(probe_resources *resources, uint8_t data_pin, uint8_t clock_pin,
                               uint32_t registers[3]) {
    if (data_pin > 17 || clock_pin > 17 || data_pin == clock_pin) return STATUS_INVALID;
    const probe_claim claims[] = {
        {RES_DEBUG, 0, true},
        {RES_GPIO, data_pin, true},
        {RES_GPIO, clock_pin, true}
    };
    if (!probe_pio_dma_claim(resources, &engine, RVSWD_OWNER, &probe_wch_rvswd_program, 1, 0,
                             claims, sizeof claims / sizeof claims[0])) {
        return STATUS_CONFLICT;
    }
    dio_pin = data_pin;
    clk_pin = clock_pin;

    PIO pio = engine.pio;
    uint sm = engine.sms[0];
    pio_sm_config config = probe_wch_rvswd_program_get_default_config(engine.offset);
    sm_config_set_out_pins(&config, dio_pin, 1);
    sm_config_set_set_pins(&config, dio_pin, 1);
    sm_config_set_in_pins(&config, dio_pin);
    sm_config_set_sideset_pins(&config, clk_pin);
    sm_config_set_out_shift(&config, false, false, 32);
    sm_config_set_in_shift(&config, false, false, 32);
    uint32_t divider = ((uint64_t)clock_get_hz(clk_sys) * 256 + RVSWD_PIO_HZ / 2) / RVSWD_PIO_HZ;
    sm_config_set_clkdiv_int_frac8(&config, divider >> 8, (uint8_t)divider);

    pio_gpio_init(pio, dio_pin);
    pio_gpio_init(pio, clk_pin);
    gpio_pull_up(dio_pin);
    gpio_pull_up(clk_pin);
    gpio_set_drive_strength(dio_pin, GPIO_DRIVE_STRENGTH_2MA);
    gpio_set_drive_strength(clk_pin, GPIO_DRIVE_STRENGTH_4MA);
    gpio_set_slew_rate(dio_pin, GPIO_SLEW_RATE_SLOW);
    gpio_set_slew_rate(clk_pin, GPIO_SLEW_RATE_SLOW);
    gpio_set_input_hysteresis_enabled(dio_pin, true);
    gpio_set_oeover(dio_pin, GPIO_OVERRIDE_NORMAL);
    gpio_set_oeover(clk_pin, GPIO_OVERRIDE_NORMAL);

    pio_sm_init(pio, sm, engine.offset + probe_wch_rvswd_offset_dispatch, &config);
    pio_sm_set_pins_with_mask(pio, sm, (1u << dio_pin) | (1u << clk_pin),
                              (1u << dio_pin) | (1u << clk_pin));
    pio_sm_set_consecutive_pindirs(pio, sm, dio_pin, 1, false);
    pio_sm_set_consecutive_pindirs(pio, sm, clk_pin, 1, true);
    pio_sm_set_enabled(pio, sm, true);

    if (!rvswd_cmd(probe_wch_rvswd_offset_reset, RVSWD_RESET_CLOCKS, true)) {
        probe_wch_rvswd_release(resources);
        return STATUS_SWIO_TIMEOUT;
    }

    uint32_t dmcontrol = 1;
    uint32_t dmstatus = 0;
    uint32_t hartinfo = 0;
    if (!rvswd_transfer_raw(true, DM_CONTROL, &dmcontrol) ||
        !rvswd_transfer_raw(false, DM_STATUS, &dmstatus) ||
        !rvswd_transfer_raw(false, DM_CONTROL, &dmcontrol) ||
        !rvswd_transfer_raw(false, DM_HARTINFO, &hartinfo) ||
        (dmcontrol & 1u) != 1u ||
        ((dmstatus & 0xfu) != 2u && (dmstatus & 0xfu) != 3u)) {
        probe_wch_rvswd_release(resources);
        return STATUS_SWIO_NO_RESPONSE;
    }
    registers[0] = dmstatus;
    registers[1] = dmcontrol;
    registers[2] = hartinfo;
    return 0;
}

uint16_t probe_wch_rvswd_transfer(bool write, uint8_t address, uint32_t *value) {
    if (address > 0x7fu) return STATUS_INVALID;
    if (!engine.pio) return STATUS_DENIED;
    return rvswd_transfer_raw(write, address, value) ? 0 : STATUS_SWIO_NO_RESPONSE;
}

uint16_t probe_wch_rvswd_command(probe_session *session, uint8_t data_pin, uint8_t clock_pin,
                                 const probe_packet *request, uint8_t *reply, uint32_t *size) {
    if (request->command == CMD_RVSWD_BEGIN) {
        uint32_t registers[3];
        uint16_t status = probe_wch_rvswd_begin(&session->resources, data_pin, clock_pin, registers);
        if (status) return status;
        for (size_t i = 0; i < 3; ++i) probe_put32(reply + 4 * i, registers[i]);
        *size = 12;
        return 0;
    }
    if (request->command == CMD_RVSWD_BATCH) {
        if (!engine.pio) return STATUS_DENIED;
        uint32_t pos = 0, out = 0;
        while (pos < request->size) {
            uint8_t hdr = request->payload[pos++];
            bool write = (hdr & 0x80u) != 0;
            uint8_t addr = hdr & 0x7fu;
            uint32_t value = 0;
            if (write) {
                if (pos + 4 > request->size) return STATUS_INVALID;
                value = probe_get32(request->payload + pos);
                pos += 4;
            } else if (out + 4 > PROBE_MAX_PAYLOAD) {
                return STATUS_INVALID;
            }
            if (!rvswd_transfer_raw(write, addr, &value)) return STATUS_SWIO_NO_RESPONSE;
            if (!write) {
                probe_put32(reply + out, value);
                out += 4;
            }
        }
        *size = out;
        return 0;
    }
    bool write = request->size == 5;
    uint32_t value = write ? probe_get32(request->payload + 1) : 0;
    uint16_t status = probe_wch_rvswd_transfer(write, request->payload[0], &value);
    if (status) return status;
    if (!write) {
        probe_put32(reply, value);
        *size = 4;
    }
    return 0;
}
