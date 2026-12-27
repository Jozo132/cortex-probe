#include "tunnel_pio.h"
#include "tunnel_uart.pio.h"
#include "hardware/clocks.h"
#include "hardware/gpio.h"

static unsigned payload_bits(const cdc_line_coding_t *line) {
    return line->data_bits + (line->parity != 0);
}

static unsigned parity_bit(const cdc_line_coding_t *line, uint8_t data) {
    return __builtin_parity(data) ^ (line->parity == 1);
}

void tunnel_pio_configure(probe_pio_dma *engine, uint8_t tx, uint8_t rx, const cdc_line_coding_t *line) {
    PIO pio = engine->pio;
    uint offset = engine->offset;
    uint sender = engine->sms[0], receiver = engine->sms[1];
    uint mask = (1u << sender) | (1u << receiver);
    uint divisor = (clock_get_hz(clk_sys) * 32ull + line->bit_rate / 2) / line->bit_rate;
    pio_set_sm_mask_enabled(pio, mask, false);

    pio_sm_config out = tunnel_uart_program_get_default_config(offset);
    sm_config_set_wrap(&out, offset + tunnel_uart_offset_tx_start, offset + tunnel_uart_offset_tx_end - 1);
    sm_config_set_clkdiv_int_frac8(&out, divisor >> 8, divisor & 255);
    sm_config_set_out_pins(&out, tx, 1);
    sm_config_set_out_shift(&out, true, false, 32);
    sm_config_set_fifo_join(&out, PIO_FIFO_JOIN_TX);
    pio_sm_init(pio, sender, offset + tunnel_uart_offset_tx_start, &out);
    pio_sm_exec(pio, sender, pio_encode_set(pio_y, payload_bits(line) + (line->stop_bits == 2 ? 2 : 1)));
    pio_sm_set_pins_with_mask(pio, sender, 1u << tx, 1u << tx);
    pio_sm_set_pindirs_with_mask(pio, sender, 1u << tx, 1u << tx);

    pio_sm_config in = tunnel_uart_program_get_default_config(offset);
    sm_config_set_wrap(&in, offset + tunnel_uart_offset_rx_start, offset + tunnel_uart_offset_rx_end - 1);
    sm_config_set_clkdiv_int_frac8(&in, divisor >> 8, divisor & 255);
    sm_config_set_in_pins(&in, rx);
    sm_config_set_jmp_pin(&in, rx);
    sm_config_set_in_shift(&in, true, false, 32);
    sm_config_set_fifo_join(&in, PIO_FIFO_JOIN_RX);
    pio_sm_init(pio, receiver, offset + tunnel_uart_offset_rx_start, &in);
    pio_sm_exec(pio, receiver, pio_encode_set(pio_y, payload_bits(line) - 1));
    pio_sm_set_pindirs_with_mask(pio, receiver, 0, 1u << rx);

    pio_gpio_init(pio, rx);
    pio_gpio_init(pio, tx);
    pio_enable_sm_mask_in_sync(pio, mask);
}

bool tunnel_pio_begin(probe_resources *resources, probe_pio_dma *engine, uint8_t owner,
                      uint8_t tx, uint8_t rx, const cdc_line_coding_t *line) {
    const probe_claim pins[] = {{RES_GPIO, tx, true}, {RES_GPIO, rx, true}};
    if (!probe_pio_dma_claim(resources, engine, owner, &tunnel_uart_program, 2, 0, pins, 2)) return false;
    tunnel_pio_configure(engine, tx, rx, line);
    return true;
}

void tunnel_pio_write(probe_pio_dma *engine, const cdc_line_coding_t *line, uint8_t byte) {
    byte &= (1u << line->data_bits) - 1;
    uint32_t frame = (uint32_t)byte << 1;
    if (line->parity) frame |= parity_bit(line, byte) << (1 + line->data_bits);
    frame |= 3u << (1 + payload_bits(line));
    pio_sm_put(engine->pio, engine->sms[0], frame);
}

bool tunnel_pio_read(probe_pio_dma *engine, const cdc_line_coding_t *line, uint8_t *byte) {
    uint32_t frame = pio_sm_get(engine->pio, engine->sms[1]) >> (32 - payload_bits(line));
    *byte = frame & ((1u << line->data_bits) - 1);
    return !line->parity || (frame >> line->data_bits) == parity_bit(line, *byte);
}
