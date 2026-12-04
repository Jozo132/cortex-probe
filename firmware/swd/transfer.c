#include "transfer.h"

#include <stddef.h>

enum { SWD_RESET_CLOCKS = 64 };

static bool idle_before_stop(const probe_swd_backend *backend) {
    for (unsigned cycle = 0; cycle < 8; ++cycle) {
        if (!backend->write_bit(backend->context, false)) return false;
    }
    return true;
}

probe_swd_result probe_swd_transfer(const probe_swd_backend *backend, bool ap, bool read,
                                    uint8_t address, uint32_t *value) {
    if (!backend || !backend->write_bit || !backend->read_bit || !backend->turnaround ||
        !backend->release || !value || (address & (uint8_t)~12u)) return PROBE_SWD_INVALID;

    probe_swd_result result = PROBE_SWD_IO;
    bool address2 = (address & 4u) != 0, address3 = (address & 8u) != 0;
    const bool request[] = {true, ap, read, address2, address3,
                            ap ^ read ^ address2 ^ address3, false, true};
    for (size_t index = 0; index < sizeof(request) / sizeof(request[0]); ++index) {
        if (!backend->write_bit(backend->context, request[index])) goto done;
    }
    if (!backend->turnaround(backend->context, true)) goto done;
    uint8_t ack = 0;
    for (unsigned index = 0; index < 3; ++index) {
        bool bit;
        if (!backend->read_bit(backend->context, &bit)) goto done;
        ack |= (uint8_t)((uint8_t)bit << index);
    }
    if (ack == 1 && read) {
        uint32_t data = 0;
        bool parity = false, received_parity;
        for (unsigned index = 0; index < 32; ++index) {
            bool bit;
            if (!backend->read_bit(backend->context, &bit)) goto done;
            data |= (uint32_t)bit << index;
            parity ^= bit;
        }
        if (!backend->read_bit(backend->context, &received_parity)) goto done;
        result = parity == received_parity ? PROBE_SWD_OK : PROBE_SWD_PARITY;
        if (!backend->turnaround(backend->context, false) || !idle_before_stop(backend)) {
            result = PROBE_SWD_IO;
            goto done;
        }
        if (result == PROBE_SWD_OK) *value = data;
        goto done;
    }
    if (ack != 1 && ack != 2 && ack != 4) {
        bool ignored;
        for (unsigned index = 0; index < 33; ++index) {
            if (!backend->read_bit(backend->context, &ignored)) goto done;
        }
    }
    if (!backend->turnaround(backend->context, false)) goto done;
    if (ack == 1) {
        bool parity = false;
        for (unsigned index = 0; index < 32; ++index) {
            bool bit = ((*value >> index) & 1u) != 0;
            if (!backend->write_bit(backend->context, bit)) goto done;
            parity ^= bit;
        }
        if (!backend->write_bit(backend->context, parity)) goto done;
        result = PROBE_SWD_OK;
    } else if (ack == 2) result = PROBE_SWD_WAIT;
    else if (ack == 4) result = PROBE_SWD_FAULT;
    else result = PROBE_SWD_BAD_ACK;
    if (!idle_before_stop(backend)) result = PROBE_SWD_IO;
done:
    backend->release(backend->context);
    return result;
}

probe_swd_result probe_swd_transfer_retry(const probe_swd_backend *backend, bool ap, bool read,
                                          uint8_t address, uint32_t *value, unsigned attempts) {
    if (!attempts || attempts > 32) return PROBE_SWD_INVALID;
    probe_swd_result status;
    do {
        status = probe_swd_transfer(backend, ap, read, address, value);
    } while (status == PROBE_SWD_WAIT && --attempts);
    return status;
}

probe_swd_result probe_swd_read_ap(const probe_swd_backend *backend, uint8_t address, uint32_t *value) {
    return probe_swd_read_ap_retry(backend, address, value, 1);
}

probe_swd_result probe_swd_read_ap_retry(const probe_swd_backend *backend, uint8_t address, uint32_t *value, unsigned attempts) {
    if (!value) return PROBE_SWD_INVALID;
    uint32_t posted, result;
    probe_swd_result status = probe_swd_transfer_retry(backend, true, true, address, &posted, attempts);
    if (status != PROBE_SWD_OK) return status;
    status = probe_swd_transfer_retry(backend, false, true, 12, &result, attempts);
    if (status == PROBE_SWD_OK) *value = result;
    return status;
}

probe_swd_result probe_swd_select(const probe_swd_backend *backend) {
    if (!backend || !backend->write_bit || !backend->release) return PROBE_SWD_INVALID;
    probe_swd_result result = PROBE_SWD_IO;
    for (unsigned index = 0; index < SWD_RESET_CLOCKS; ++index) {
        if (!backend->write_bit(backend->context, true)) goto done;
    }
    for (unsigned index = 0; index < 16; ++index) {
        if (!backend->write_bit(backend->context, ((UINT16_C(0xe79e) >> index) & 1u) != 0)) goto done;
    }
    for (unsigned index = 0; index < SWD_RESET_CLOCKS; ++index) {
        if (!backend->write_bit(backend->context, true)) goto done;
    }
    if (!idle_before_stop(backend)) goto done;
    result = PROBE_SWD_OK;
done:
    backend->release(backend->context);
    return result;
}