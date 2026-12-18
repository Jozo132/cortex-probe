#ifndef PROBE_ONBOARD_H
#define PROBE_ONBOARD_H

#include <stdbool.h>
#include <stdint.h>

enum { BOARD_NONE, BOARD_SHORT, BOARD_LONG };
enum { PROBE_BOARD_DATA_GPIO_COUNT = 16 };
#define PROBE_BOARD_DATA_GPIO_MASK UINT32_C(0xffff)
void board_init(void);
void board_self_test(uint64_t now);
void board_activity_pulse(uint64_t now);
unsigned board_service(uint64_t now, bool connected, bool active, bool stopped);
void board_release_external(void);
bool board_gpio_status(uint8_t pin, uint8_t *status);
bool board_data_prepare(uint32_t mask);
bool board_data_drive(uint32_t mask, uint32_t values);
bool board_data_release(uint32_t mask);
bool board_data_inputs_valid(uint32_t mask);
uint32_t board_data_read(void);

#endif