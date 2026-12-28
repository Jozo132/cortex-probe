#include "rp2350_pio.h"

#include "hardware/clocks.h"
#include "hardware/pio.h"
#include "hardware/structs/io_bank0.h"
#include "hardware/structs/pads_bank0.h"
#include "pico/stdlib.h"
#include "pico/time.h"
#include "resource/pio_dma.h"
#include "swd_bits.pio.h"
#include "jtag_bits.pio.h"

enum { SWD_PIO_OWNER = 15, SWD_PIO_MIN_HZ = 1000, SWD_PIO_MAX_HZ = 5000000,
       SWD_PIO_TIMEOUT_US = 100000 };

static struct {
    probe_pio_dma engine;
    probe_resources *resources;
    uint8_t dio, clock;
    bool target_drives, data_output, clock_output;
} swd;

static struct {
    probe_pio_dma engine;
    probe_resources *resources;
    bool failed;
    uint8_t pins[4];
} jtag;

enum { JTAG_PIO_OWNER = 16 };
enum { JTAG_TMS, JTAG_TCK, JTAG_TDI, JTAG_TDO };

uint8_t probe_swd_pio_pin_levels(uint8_t dio, uint8_t clock) {
    return (uint8_t)((gpio_get(clock) ? 1u : 0u) | (gpio_get(dio) ? 2u : 0u) |
                     (gpio_get(22) ? 0x80u : 0u));
}

static uint32_t clock_divider(uint32_t hz) {
    if (hz < SWD_PIO_MIN_HZ || hz > SWD_PIO_MAX_HZ) return 0;
    uint64_t divider = ((uint64_t)clock_get_hz(clk_sys) * 256u + 4u * hz - 1u) / (4u * hz);
    return divider < 256 || divider > UINT32_C(0xffffff) ? 0 : (uint32_t)divider;
}

bool probe_swd_pio_set_clock(uint32_t hz) {
    uint32_t divider = clock_divider(hz);
    if (!divider || !swd.engine.pio) return false;
    uint sm = swd.engine.sms[0];
    pio_sm_set_enabled(swd.engine.pio, sm, false);
    pio_sm_set_clkdiv_int_frac8(swd.engine.pio, sm, divider >> 8, (uint8_t)divider);
    pio_sm_clkdiv_restart(swd.engine.pio, sm);
    return true;
}

static void select_pio_pin(PIO pio, uint pin) {
    hw_write_masked(&pads_bank0_hw->io[pin], PADS_BANK0_GPIO0_IE_BITS,
                    PADS_BANK0_GPIO0_IE_BITS | PADS_BANK0_GPIO0_OD_BITS);
    hw_write_masked(&io_bank0_hw->io[pin].ctrl,
                    PIO_FUNCSEL_NUM(pio, pin) << IO_BANK0_GPIO0_CTRL_FUNCSEL_LSB,
                    IO_BANK0_GPIO0_CTRL_FUNCSEL_BITS);
#if HAS_PADS_BANK0_ISOLATION
    hw_clear_bits(&pads_bank0_hw->io[pin], PADS_BANK0_GPIO0_ISO_BITS);
#endif
}

static bool __not_in_flash_func(run_bits)(uint offset, uint32_t output, unsigned count, uint32_t *input) {
    if (!swd.engine.pio || !count || count > 32) return false;
    PIO pio = swd.engine.pio;
    uint sm = swd.engine.sms[0];
    pio_sm_set_enabled(pio, sm, false);
    pio_sm_clear_fifos(pio, sm);
    pio_sm_restart(pio, sm);
    pio_sm_exec(pio, sm, pio_encode_set(pio_x, count - 1));
    pio_sm_exec(pio, sm, pio_encode_jmp(swd.engine.offset + offset));
    if (!input) pio_sm_put(pio, sm, output);
    pio_sm_set_enabled(pio, sm, true);
    uint64_t deadline = time_us_64() + SWD_PIO_TIMEOUT_US;
    while (pio_sm_is_rx_fifo_empty(pio, sm)) {
        if (time_us_64() >= deadline) {
            pio_sm_set_enabled(pio, sm, false);
            return false;
        }
        tight_loop_contents();
    }
    uint32_t result = pio_sm_get(pio, sm);
    pio_sm_set_enabled(pio, sm, false);
    if (input) *input = count == 32 ? result : result >> (32 - count);
    return true;
}

static bool write_bits(void *context, uint32_t bits, unsigned count) {
    (void)context;
    if (swd.target_drives || !swd.engine.pio) return false;
    if (!swd.clock_output) {
        gpio_set_oeover(swd.clock, GPIO_OVERRIDE_NORMAL);
        swd.clock_output = true;
    }
    if (!swd.data_output) {
        pio_sm_set_pins_with_mask(swd.engine.pio, swd.engine.sms[0],
                                  (bits & 1u) << swd.dio, 1u << swd.dio);
        gpio_set_oeover(swd.dio, GPIO_OVERRIDE_NORMAL);
        swd.data_output = true;
    }
    return run_bits(probe_swd_bits_offset_write, bits, count, NULL);
}

static bool read_bits(void *context, uint32_t *bits, unsigned count) {
    (void)context;
    return swd.target_drives && bits && run_bits(probe_swd_bits_offset_read, 0, count, bits);
}

static bool write_bit(void *context, bool bit) { return write_bits(context, bit, 1); }
static bool read_bit(void *context, bool *bit) {
    uint32_t value;
    if (!bit || !read_bits(context, &value, 1)) return false;
    *bit = value != 0;
    return true;
}

static bool turnaround(void *context, bool target_drives) {
    (void)context;
    if (swd.target_drives == target_drives || !swd.engine.pio) return false;
    gpio_set_oeover(swd.dio, GPIO_OVERRIDE_LOW);
    swd.data_output = false;
    uint32_t ignored;
    if (!run_bits(probe_swd_bits_offset_read, 0, 1, &ignored)) return false;
    swd.target_drives = target_drives;
    return true;
}

static void release(void *context) {
    (void)context;
    if (!swd.engine.pio) return;
    gpio_set_oeover(swd.dio, GPIO_OVERRIDE_LOW);
    pio_sm_set_enabled(swd.engine.pio, swd.engine.sms[0], false);
    swd.target_drives = false;
    swd.data_output = false;
}

bool probe_swd_pio_begin(probe_session *session, uint8_t dio, uint8_t clock, uint32_t hz,
                         probe_swd_backend *backend) {
    if (!session || !backend || dio == clock || dio > 29 || clock > 29 ||
        hz < SWD_PIO_MIN_HZ || hz > SWD_PIO_MAX_HZ || swd.engine.pio) return false;
    uint32_t divider = clock_divider(hz);
    if (!divider) return false;
    if (!probe_pio_dma_claim(&session->resources, &swd.engine, SWD_PIO_OWNER,
                             &probe_swd_bits_program, 1, 0, NULL, 0)) return false;
    swd.resources = &session->resources;
    swd.dio = dio;
    swd.clock = clock;
    PIO pio = swd.engine.pio;
    uint sm = swd.engine.sms[0];
    gpio_set_oeover(dio, GPIO_OVERRIDE_LOW);
    gpio_set_oeover(clock, GPIO_OVERRIDE_LOW);
    gpio_disable_pulls(dio);
    gpio_disable_pulls(clock);
    select_pio_pin(pio, dio);
    select_pio_pin(pio, clock);
    pio_sm_config config = probe_swd_bits_program_get_default_config(swd.engine.offset);
    sm_config_set_out_pins(&config, dio, 1);
    sm_config_set_in_pins(&config, dio);
    sm_config_set_sideset_pins(&config, clock);
    sm_config_set_out_shift(&config, true, false, 32);
    sm_config_set_in_shift(&config, true, false, 32);
    sm_config_set_clkdiv_int_frac8(&config, (uint32_t)(divider >> 8), (uint8_t)divider);
    pio_sm_init(pio, sm, swd.engine.offset + probe_swd_bits_offset_stop, &config);
    pio_sm_set_pins_with_mask(pio, sm, 0, (1u << dio) | (1u << clock));
    pio_sm_set_consecutive_pindirs(pio, sm, dio, 1, true);
    pio_sm_set_consecutive_pindirs(pio, sm, clock, 1, true);
    *backend = (probe_swd_backend){.write_bit = write_bit, .read_bit = read_bit,
        .turnaround = turnaround, .release = release, .write_bits = write_bits, .read_bits = read_bits};
    return true;
}

void probe_swd_pio_end(void) {
    if (!swd.engine.pio) return;
    release(NULL);
    swd.clock_output = false;
    gpio_init(swd.dio);
    gpio_init(swd.clock);
    gpio_set_oeover(swd.dio, GPIO_OVERRIDE_LOW);
    gpio_set_oeover(swd.clock, GPIO_OVERRIDE_LOW);
    probe_pio_dma_release(swd.resources, &swd.engine);
    swd.resources = NULL;
}

bool probe_jtag_pio_set_clock(uint32_t hz) {
    uint32_t divider = clock_divider(hz);
    if (!divider || !jtag.engine.pio) return false;
    uint sm = jtag.engine.sms[0];
    pio_sm_set_enabled(jtag.engine.pio, sm, false);
    pio_sm_set_clkdiv_int_frac8(jtag.engine.pio, sm, divider >> 8, (uint8_t)divider);
    pio_sm_clkdiv_restart(jtag.engine.pio, sm);
    return true;
}

bool probe_jtag_pio_begin(probe_session *session, uint32_t hz, const uint8_t pins[4]) {
    uint32_t divider = clock_divider(hz);
    if (!session || !divider || jtag.engine.pio ||
        !probe_pio_dma_claim(&session->resources, &jtag.engine, JTAG_PIO_OWNER,
                             &probe_jtag_bits_program, 1, 0, NULL, 0)) return false;
    jtag.resources = &session->resources;
    jtag.failed = false;
    PIO pio = jtag.engine.pio;
    uint sm = jtag.engine.sms[0];
    for (unsigned i = 0; i < 4; ++i) {
        uint pin = jtag.pins[i] = pins[i];
        gpio_set_oeover(pin, GPIO_OVERRIDE_LOW);
        gpio_disable_pulls(pin);
        select_pio_pin(pio, pin);
    }
    pio_sm_config config = probe_jtag_bits_program_get_default_config(jtag.engine.offset);
    sm_config_set_out_pins(&config, pins[JTAG_TDI], 1);
    sm_config_set_set_pins(&config, pins[JTAG_TMS], 1);
    sm_config_set_in_pins(&config, pins[JTAG_TDO]);
    sm_config_set_sideset_pins(&config, pins[JTAG_TCK]);
    sm_config_set_out_shift(&config, true, false, 32);
    sm_config_set_in_shift(&config, true, false, 32);
    sm_config_set_clkdiv_int_frac8(&config, divider >> 8, (uint8_t)divider);
    pio_sm_init(pio, sm, jtag.engine.offset, &config);
    uint32_t outputs = (1u << pins[JTAG_TMS]) | (1u << pins[JTAG_TCK]) | (1u << pins[JTAG_TDI]);
    pio_sm_set_pins_with_mask(pio, sm, 1u << pins[JTAG_TMS], outputs);
    for (unsigned i = 0; i < 4; ++i) pio_sm_set_consecutive_pindirs(pio, sm, pins[i], 1, i != JTAG_TDO);
    for (unsigned i = 0; i < 3; ++i) gpio_set_oeover(pins[i], GPIO_OVERRIDE_NORMAL);
    return true;
}

bool probe_jtag_pio_bits(void *context, bool tms, uint32_t tdi, unsigned count, uint32_t *tdo) {
    (void)context;
    if (!jtag.engine.pio || jtag.failed || !count || count > 32) return false;
    PIO pio = jtag.engine.pio;
    uint sm = jtag.engine.sms[0];
    pio_sm_set_enabled(pio, sm, false);
    pio_sm_clear_fifos(pio, sm);
    pio_sm_restart(pio, sm);
    pio_sm_exec(pio, sm, pio_encode_set(pio_pins, tms));
    pio_sm_exec(pio, sm, pio_encode_set(pio_x, count - 1));
    pio_sm_exec(pio, sm, pio_encode_jmp(jtag.engine.offset));
    pio_sm_put(pio, sm, tdi);
    pio_sm_set_enabled(pio, sm, true);
    uint64_t deadline = time_us_64() + SWD_PIO_TIMEOUT_US;
    while (pio_sm_is_rx_fifo_empty(pio, sm)) {
        if (time_us_64() >= deadline) {
            jtag.failed = true;
            probe_jtag_pio_release(NULL);
            return false;
        }
        tight_loop_contents();
    }
    uint32_t result = pio_sm_get(pio, sm);
    pio_sm_set_enabled(pio, sm, false);
    if (tdo) *tdo = count == 32 ? result : result >> (32 - count);
    return true;
}

bool probe_jtag_pio_cycle(void *context, bool tms, bool tdi, bool *tdo) {
    uint32_t value = 0;
    if (!probe_jtag_pio_bits(context, tms, tdi, 1, tdo ? &value : NULL)) return false;
    if (tdo) *tdo = value != 0;
    return true;
}

void probe_jtag_pio_release(void *context) {
    (void)context;
    if (!jtag.engine.pio) return;
    for (unsigned i = 0; i < 4; ++i) gpio_set_oeover(jtag.pins[i], GPIO_OVERRIDE_LOW);
    pio_sm_set_enabled(jtag.engine.pio, jtag.engine.sms[0], false);
}

void probe_jtag_pio_end(void) {
    if (!jtag.engine.pio) return;
    probe_jtag_pio_release(NULL);
    for (unsigned i = 0; i < 4; ++i) {
        uint pin = jtag.pins[i];
        gpio_init(pin);
        gpio_set_oeover(pin, GPIO_OVERRIDE_LOW);
    }
    probe_pio_dma_release(jtag.resources, &jtag.engine);
    jtag.resources = NULL;
}
