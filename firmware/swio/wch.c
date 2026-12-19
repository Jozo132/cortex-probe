#include "wch.h"

#include "hardware/clocks.h"
#include "pico/stdlib.h"
#include "resource/pio_dma.h"
#include "swio.pio.h"

enum {
    SWIO_OWNER = 23, PIO_HZ = 10000000,
    TRANSFER_TIMEOUT_US = 250, LINE_RESET_US = 40,
    DM_CONTROL = 0x10, DM_STATUS = 0x11, SDI_CAPABILITY = 0x7c,
    SDI_CONFIG = 0x7d, SDI_SHADOW_CONFIG = 0x7e
};
static const uint32_t sdi_output_enable = UINT32_C(0x5aa50400);
static probe_pio_dma engine;
static uint8_t active_pin;

void probe_wch_swio_release(probe_resources *resources) {
    if (!engine.pio) return;
    gpio_set_oeover(active_pin, GPIO_OVERRIDE_LOW);
    gpio_init(active_pin);
    gpio_disable_pulls(active_pin);
    probe_pio_dma_release(resources, &engine);
}

static bool transfer(bool write, uint8_t address, uint32_t *value) {
    PIO pio = engine.pio;
    uint sm = engine.sms[0];
    pio_sm_put(pio, sm, UINT32_C(0x100) | ((uint32_t)address << 1) | write);
    if (write) pio_sm_put(pio, sm, *value);

    uint64_t deadline = time_us_64() + TRANSFER_TIMEOUT_US;
    while (pio_sm_is_rx_fifo_empty(pio, sm)) {
        if (time_us_64() >= deadline) return false;
        tight_loop_contents();
    }
    uint32_t reply = pio_sm_get(pio, sm);
    if (!write) *value = reply;
    return true;
}

static bool write_register(uint8_t address, uint32_t value) {
    return transfer(true, address, &value);
}

uint16_t probe_wch_swio_begin(probe_resources *resources, uint8_t pin, uint32_t registers[3]) {
    if (pin > 17) return STATUS_INVALID;
    const probe_claim claims[] = {{RES_DEBUG, 0, true}, {RES_GPIO, pin, true}};
    if (!probe_pio_dma_claim(resources, &engine, SWIO_OWNER, &probe_wch_swio_program, 1, 0,
                             claims, sizeof claims / sizeof claims[0])) return STATUS_CONFLICT;
    active_pin = pin;

    gpio_init(active_pin);
    gpio_pull_up(active_pin);
    gpio_set_drive_strength(active_pin, GPIO_DRIVE_STRENGTH_2MA);
    gpio_put(active_pin, false);
    gpio_set_oeover(active_pin, GPIO_OVERRIDE_NORMAL);
    busy_wait_us_32(5);
    if (!gpio_get(active_pin)) return STATUS_SWIO_NO_RESPONSE;

    // The reset pulse only drives low.
    gpio_set_dir(active_pin, GPIO_OUT);
    busy_wait_us_32(LINE_RESET_US);
    gpio_set_dir(active_pin, GPIO_IN);
    busy_wait_us_32(5);

    PIO pio = engine.pio;
    uint sm = engine.sms[0];
    pio_sm_config config = probe_wch_swio_program_get_default_config(engine.offset);
    sm_config_set_in_pins(&config, active_pin);
    sm_config_set_set_pins(&config, active_pin, 1);
    sm_config_set_sideset_pins(&config, active_pin);
    sm_config_set_out_shift(&config, false, false, 32);
    sm_config_set_in_shift(&config, false, false, 32);
    uint32_t divider = ((uint64_t)clock_get_hz(clk_sys) * 256 + PIO_HZ / 2) / PIO_HZ;
    sm_config_set_clkdiv_int_frac8(&config, divider >> 8, (uint8_t)divider);
    pio_sm_init(pio, sm, engine.offset, &config);
    pio_sm_set_pins_with_mask(pio, sm, 0, 1u << active_pin);
    pio_sm_set_consecutive_pindirs(pio, sm, active_pin, 1, false);
    pio_gpio_init(pio, active_pin);
    pio_sm_set_enabled(pio, sm, true);

    uint32_t capability, config_readback, dmstatus;
    if (!write_register(SDI_SHADOW_CONFIG, sdi_output_enable) ||
        !write_register(SDI_CONFIG, sdi_output_enable) ||
        !write_register(DM_CONTROL, 1) ||
        !transfer(false, SDI_CAPABILITY, &capability) ||
        !transfer(false, SDI_CONFIG, &config_readback) ||
        !transfer(false, DM_STATUS, &dmstatus)) return STATUS_SWIO_TIMEOUT;

    // Validate independent link-layer and debug-module fields before leasing SWIO.
    if ((capability >> 16) != 1 || !(capability & 0x400) ||
        (config_readback & 0x1f00) != 0x400 ||
        (dmstatus & 0x8f) != 0x82) return STATUS_SWIO_NO_RESPONSE;
    registers[0] = capability;
    registers[1] = config_readback;
    registers[2] = dmstatus;
    return 0;
}

uint16_t probe_wch_swio_transfer(bool write, uint8_t address, uint32_t *value) {
    if (address > 0x7f) return STATUS_INVALID;
    if (!engine.pio) return STATUS_DENIED;
    return transfer(write, address, value) ? 0 : STATUS_SWIO_TIMEOUT;
}

uint16_t probe_wch_swio_command(probe_session *session, uint8_t pin, const probe_packet *request,
                                uint8_t *reply, uint32_t *size) {
    if (request->command == CMD_SWIO_BEGIN) {
        uint32_t registers[3];
        uint16_t status = probe_wch_swio_begin(&session->resources, pin, registers);
        if (status) return status;
        for (size_t i = 0; i < 3; ++i) probe_put32(reply + 4 * i, registers[i]);
        *size = 12;
        return 0;
    }
    bool write = request->size == 5;
    uint32_t value = write ? probe_get32(request->payload + 1) : 0;
    uint16_t status = probe_wch_swio_transfer(write, request->payload[0], &value);
    if (status) return status;
    if (!write) {
        probe_put32(reply, value);
        *size = 4;
    }
    return 0;
}
