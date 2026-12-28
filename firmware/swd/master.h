#ifndef PROBE_SWD_MASTER_H
#define PROBE_SWD_MASTER_H

#include "protocol/dispatch.h"
#include "usb/dap.h"

uint16_t probe_swd_master_command(probe_session *session, const probe_packet *request,
                                  uint8_t *data, uint32_t *size, uint64_t now);
bool probe_swd_master_swap_active(probe_session *session, uint64_t now);
bool probe_swd_master_open_harness(probe_session *session, uint32_t mask);
void probe_swd_master_reset(void);
bool probe_swd_master_routes(uint8_t dio, uint8_t clock, uint32_t outputs, const uint8_t *pads);
void probe_jtag_master_routes(const uint8_t *pins);
bool probe_swd_master_receiver_policy(const uint8_t *data, size_t size, const uint8_t *pads);
bool probe_swd_master_stream_grant(probe_session *session, uint32_t mask);
bool probe_swd_master_routed_inputs(probe_session *session, uint32_t mask, uint64_t now);
bool probe_swd_master_locked_inputs(probe_session *session, uint32_t mask, uint64_t now);
bool probe_swd_master_locked_digital_inputs(probe_session *session, uint32_t mask, uint64_t now);
bool probe_swd_master_encoder_lease(probe_session *session, uint64_t now);
bool probe_swd_master_encoder_inputs(probe_session *session, uint32_t mask, uint64_t now);
size_t probe_swd_dap_command(probe_session *session, uint8_t packet[PROBE_DAP_SIZE], size_t size,
                             const char *serial, uint64_t now, bool allow_jtag, bool allow_swd);

#endif
