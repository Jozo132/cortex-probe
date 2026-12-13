#ifndef TEST_HARDWARE_GPIO_H
#define TEST_HARDWARE_GPIO_H
#include <stdint.h>
#include "pico/stdlib.h"
uint32_t gpio_get_all(void);
void gpio_put_masked(uint32_t mask, uint32_t levels);
void gpio_set_dir_in_masked(uint32_t mask);
#endif