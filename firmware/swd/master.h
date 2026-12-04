#ifndef PROBE_SWD_MASTER_H
#define PROBE_SWD_MASTER_H

#include "protocol/dispatch.h"
#include "usb/dap.h"

uint16_t probe_swd_master_command(probe_session *session, const probe_packet *request,
                                  uint8_t *data, uint32_t *size, uint64_t now);
void probe_swd_master_reset(void);
size_t probe_swd_dap_command(probe_session *session, uint8_t packet[PROBE_DAP_SIZE], size_t size,
                             const char *serial, uint64_t now);

#endif