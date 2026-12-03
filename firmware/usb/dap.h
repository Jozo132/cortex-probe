#ifndef PROBE_DAP_H
#define PROBE_DAP_H

#include <stddef.h>
#include <stdint.h>

enum { PROBE_DAP_SIZE = 64 };
size_t probe_dap_reply(uint8_t packet[PROBE_DAP_SIZE], size_t size, const char *serial);

#endif