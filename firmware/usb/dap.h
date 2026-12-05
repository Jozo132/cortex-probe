#ifndef PROBE_DAP_H
#define PROBE_DAP_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "swd/transfer.h"

enum { PROBE_DAP_SIZE = 64 };
typedef struct {
	uint16_t wait_retries, match_retries;
	uint32_t match_mask;
} probe_dap_config;

typedef struct {
	void *context;
	bool (*connect)(void *context);
	void (*disconnect)(void *context);
	bool (*clock)(void *context, uint32_t hz);
	bool (*sequence)(void *context, const uint8_t *bits, unsigned count);
	probe_swd_result (*transfer)(void *context, bool ap, bool read, uint8_t address, uint32_t *value, unsigned attempts);
	uint8_t (*pins)(void *context);
	probe_dap_config *config;
	bool (*jtag_connect)(void *context);
	bool (*jtag_sequence)(void *context, const uint8_t *input, size_t size, uint8_t *output, size_t *written);
} probe_dap_io;

size_t probe_dap_reply(uint8_t packet[PROBE_DAP_SIZE], size_t size, const char *serial, const probe_dap_io *io);

#endif