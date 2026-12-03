#ifndef PROBE_ONBOARD_H
#define PROBE_ONBOARD_H

#include <stdbool.h>
#include <stdint.h>

enum { BOARD_NONE, BOARD_SHORT, BOARD_LONG };
void board_init(void);
void board_self_test(uint64_t now);
unsigned board_service(uint64_t now, bool connected, bool stopped);
void board_release_external(void);
bool board_gpio_status(uint8_t pin, uint8_t *status);

#endif