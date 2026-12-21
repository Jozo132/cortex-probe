#ifndef TEST_PICO_STDLIB_H
#define TEST_PICO_STDLIB_H

#include <stdbool.h>
#include <stdint.h>

#define __not_in_flash_func(name) name

enum { GPIO_OVERRIDE_NORMAL = 0, GPIO_OVERRIDE_LOW = 2, GPIO_IN = 0, GPIO_OUT = 1, GPIO_FUNC_SIO = 5 };
typedef struct { uint32_t status; } test_gpio_io;
typedef struct { test_gpio_io io[30]; } test_io_bank;
extern test_io_bank *io_bank0_hw;
#define IO_BANK0_GPIO0_STATUS_OETOPAD_BITS (1u << 0)

unsigned gpio_get_function(unsigned pin);
unsigned gpio_get_dir(unsigned pin);
bool gpio_get(unsigned pin);
void gpio_set_oeover(unsigned pin, unsigned value);
void gpio_disable_pulls(unsigned pin);
void gpio_init(unsigned pin);
void gpio_set_pulls(unsigned pin, bool up, bool down);
void gpio_put(unsigned pin, bool value);
void gpio_set_dir(unsigned pin, bool output);
void gpio_put_masked(uint32_t mask, uint32_t values);
void gpio_set_dir_out_masked(uint32_t mask);
void gpio_set_dir_in_masked(uint32_t mask);
uint32_t gpio_get_all(void);

#endif