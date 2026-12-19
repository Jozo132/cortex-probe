#ifndef PROBE_FIXTURE_FLASH_H
#define PROBE_FIXTURE_FLASH_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

bool probe_fixture_flash_load(uint8_t *data, size_t *size);
bool probe_fixture_flash_save(const uint8_t *data, size_t size);

#endif
