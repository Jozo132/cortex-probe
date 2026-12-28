#ifndef PROBE_ONBOARD_H
#define PROBE_ONBOARD_H

#include <stdbool.h>
#include <stdint.h>

enum { BOARD_NONE, BOARD_SHORT, BOARD_LONG };
enum { PROBE_LEGACY_DATA_GPIO_COUNT = 16 };
#if PROBE_RUNTIME_PINOUT
enum { PROBE_BOARD_DATA_GPIO_COUNT = 18 };
#else
enum { PROBE_BOARD_DATA_GPIO_COUNT = PROBE_LEGACY_DATA_GPIO_COUNT };
#endif
#define PROBE_BOARD_DATA_GPIO_MASK ((UINT32_C(1) << PROBE_BOARD_DATA_GPIO_COUNT) - 1u)

static inline unsigned board_uart_unit(unsigned pin) { return pin >= 4 && pin < 12; }
static inline bool board_uart_pair(unsigned tx, unsigned rx) {
    return tx < 18 && rx < 18 && !(tx & 1u) && (rx & 1u) && board_uart_unit(tx) == board_uart_unit(rx);
}
static inline bool board_tunnel_pair(unsigned tx, unsigned rx) {
    return board_uart_pair(tx, rx) || board_uart_pair(rx, tx) ||
           (tx < 18 && rx < 18 && (tx ^ rx) & 1u && (tx + 1 == rx || rx + 1 == tx));
}
void board_init(void);
void board_self_test(uint64_t now);
void board_activity_pulse(uint64_t now);
bool board_led_due(uint64_t now);
unsigned board_service(uint64_t now, bool connected, bool active, bool stopped);
void board_release_external(void);
bool board_gpio_status(uint8_t pin, uint8_t *status);
bool board_data_prepare(uint32_t mask);
bool board_data_drive(uint32_t mask, uint32_t values);
void board_data_mark_revoked(uint32_t mask);
bool board_data_release(uint32_t mask);
bool board_data_inputs_valid(uint32_t mask);
uint32_t board_data_read(void);

#endif
