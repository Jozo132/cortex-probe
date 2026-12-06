#ifndef TEST_PICO_FLASH_H
#define TEST_PICO_FLASH_H
#include <stdint.h>
#define __not_in_flash_func(name) name
#define PICO_OK 0
int flash_safe_execute(void (*callback)(void *), void *context, uint32_t timeout);
#endif