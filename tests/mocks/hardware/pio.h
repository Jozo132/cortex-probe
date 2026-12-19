#ifndef TEST_HARDWARE_PIO_H
#define TEST_HARDWARE_PIO_H

#include <stdbool.h>
#include <stdint.h>

typedef unsigned int uint;
typedef struct { uint32_t fdebug, rxf[4]; } sim_pio_registers;
typedef sim_pio_registers *PIO;
typedef struct { const uint16_t *instructions; uint8_t length; int8_t origin; } pio_program_t;
typedef struct { uint wrap_bottom, wrap_top, jump_pin; } pio_sm_config;
enum { PIO_FDEBUG_RXSTALL_LSB = 0, PIO_FIFO_JOIN_RX = 2 };
enum { pio_pins, pio_x, pio_y, pio_osr };

static inline uint16_t pio_encode_in(uint source, uint bits) { return 0x4000 | (source << 5) | (bits & 31u); }
static inline uint16_t pio_encode_jmp(uint address) { return address; }
static inline uint16_t pio_encode_jmp_y_dec(uint address) { return 0x80 | address; }
static inline uint16_t pio_encode_mov(uint dest, uint source) { return 0xa000 | (dest << 5) | source; }
static inline uint16_t pio_encode_pull(bool empty, bool block) { return 0x8080 | (empty << 6) | (block << 5); }
static inline uint16_t pio_encode_set(uint dest, uint value) { return 0xe000 | (dest << 5) | value; }
static inline uint16_t pio_encode_wait_gpio(bool high, uint pin) { return 0x2000 | (high << 7) | pin; }
static inline pio_sm_config pio_get_default_sm_config(void) { return (pio_sm_config){0}; }
static inline void sm_config_set_in_pins(pio_sm_config *config, uint pin) { (void)config; (void)pin; }
static inline void sm_config_set_jmp_pin(pio_sm_config *config, uint pin) { config->jump_pin = pin; }
static inline void sm_config_set_in_shift(pio_sm_config *config, bool right, bool push, uint threshold) {
    (void)config; (void)right; (void)push; (void)threshold;
}
static inline void sm_config_set_fifo_join(pio_sm_config *config, uint join) { (void)config; (void)join; }
static inline void sm_config_set_clkdiv_int_frac8(pio_sm_config *config, uint integer, uint fraction) {
    (void)config; (void)integer; (void)fraction;
}
static inline void sm_config_set_wrap(pio_sm_config *config, uint bottom, uint top) {
    config->wrap_bottom = bottom; config->wrap_top = top;
}
int pio_sm_init(PIO pio, uint sm, uint pc, const pio_sm_config *config);
uint pio_sm_get_rx_fifo_level(PIO pio, uint sm);
uint32_t pio_sm_get(PIO pio, uint sm);
void pio_sm_put(PIO pio, uint sm, uint32_t value);
void pio_sm_set_enabled(PIO pio, uint sm, bool enabled);
bool pio_sm_is_rx_fifo_empty(PIO pio, uint sm);
void pio_enable_sm_mask_in_sync(PIO pio, uint mask);
uint pio_get_dreq(PIO pio, uint sm, bool tx);

#endif