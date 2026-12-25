#ifndef PROBE_SWD_TRANSFER_H
#define PROBE_SWD_TRANSFER_H

#include <stdbool.h>
#include <stdint.h>

typedef struct {
    void *context;
    bool (*write_bit)(void *context, bool bit);
    bool (*read_bit)(void *context, bool *bit);
    bool (*turnaround)(void *context, bool target_drives);
    void (*release)(void *context);
    bool (*write_bits)(void *context, uint32_t bits, unsigned count);
    bool (*read_bits)(void *context, uint32_t *bits, unsigned count);
} probe_swd_backend;

typedef enum {
    PROBE_SWD_OK, PROBE_SWD_WAIT, PROBE_SWD_FAULT, PROBE_SWD_BAD_ACK,
    PROBE_SWD_PARITY, PROBE_SWD_IO, PROBE_SWD_INVALID, PROBE_SWD_DENIED,
    PROBE_SWD_NO_RESPONSE
} probe_swd_result;

probe_swd_result probe_swd_transfer(const probe_swd_backend *backend, bool ap, bool read,
                                    uint8_t address, uint32_t *value);
probe_swd_result probe_swd_transfer_retry(const probe_swd_backend *backend, bool ap, bool read,
                                          uint8_t address, uint32_t *value, unsigned attempts);
probe_swd_result probe_swd_read_ap(const probe_swd_backend *backend, uint8_t address, uint32_t *value);
probe_swd_result probe_swd_read_ap_retry(const probe_swd_backend *backend, uint8_t address, uint32_t *value, unsigned attempts);
probe_swd_result probe_swd_select(const probe_swd_backend *backend);
probe_swd_result probe_swd_select_v2(const probe_swd_backend *backend, uint32_t targetsel);

#endif