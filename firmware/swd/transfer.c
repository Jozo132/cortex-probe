#include "transfer.h"

#include <stddef.h>

enum { SWD_RESET_CLOCKS = 64 };

static bool write_bits(const probe_swd_backend *backend, uint32_t bits, unsigned count) {
    if (backend->write_bits) return backend->write_bits(backend->context, bits, count);
    for (unsigned index = 0; index < count; ++index) {
        if (!backend->write_bit(backend->context, ((bits >> index) & 1u) != 0)) return false;
    }
    return true;
}

static bool read_bits(const probe_swd_backend *backend, uint32_t *bits, unsigned count) {
    if (backend->read_bits) return backend->read_bits(backend->context, bits, count);
    *bits = 0;
    for (unsigned index = 0; index < count; ++index) {
        bool bit;
        if (!backend->read_bit(backend->context, &bit)) return false;
        *bits |= (uint32_t)bit << index;
    }
    return true;
}

static bool parity32(uint32_t value) {
    value ^= value >> 16;
    value ^= value >> 8;
    value ^= value >> 4;
    value ^= value >> 2;
    value ^= value >> 1;
    return (value & 1u) != 0;
}

static bool idle_before_stop(const probe_swd_backend *backend) {
    return write_bits(backend, 0, 8);
}

probe_swd_result probe_swd_transfer(const probe_swd_backend *backend, bool ap, bool read,
                                    uint8_t address, uint32_t *value) {
    if (!backend || !backend->write_bit || !backend->read_bit || !backend->turnaround ||
        !backend->release || !value || (address & (uint8_t)~12u)) return PROBE_SWD_INVALID;

    probe_swd_result result = PROBE_SWD_IO;
    bool address2 = (address & 4u) != 0, address3 = (address & 8u) != 0;
    uint32_t request = 0x81u | ((uint32_t)ap << 1) | ((uint32_t)read << 2) |
                       ((uint32_t)address2 << 3) | ((uint32_t)address3 << 4) |
                       ((uint32_t)(ap ^ read ^ address2 ^ address3) << 5);
    if (!write_bits(backend, request, 8)) goto done;
    if (!backend->turnaround(backend->context, true)) goto done;
    uint32_t ack;
    if (!read_bits(backend, &ack, 3)) goto done;
    if (ack == 1 && read) {
        uint32_t data, received_parity;
        if (!read_bits(backend, &data, 32) || !read_bits(backend, &received_parity, 1)) goto done;
        result = parity32(data) == (received_parity != 0) ? PROBE_SWD_OK : PROBE_SWD_PARITY;
        if (!backend->turnaround(backend->context, false) || !idle_before_stop(backend)) {
            result = PROBE_SWD_IO;
            goto done;
        }
        if (result == PROBE_SWD_OK) *value = data;
        goto done;
    }
    if (ack != 1 && ack != 2 && ack != 4) {
        uint32_t ignored;
        if (!read_bits(backend, &ignored, 32) || !read_bits(backend, &ignored, 1)) goto done;
    }
    if (!backend->turnaround(backend->context, false)) goto done;
    if (ack == 1) {
        if (!write_bits(backend, *value, 32) || !write_bits(backend, parity32(*value), 1)) goto done;
        result = PROBE_SWD_OK;
    } else if (ack == 2) result = PROBE_SWD_WAIT;
    else if (ack == 4) result = PROBE_SWD_FAULT;
    else result = ack == 0 || ack == 7 ? PROBE_SWD_NO_RESPONSE : PROBE_SWD_BAD_ACK;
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
    uint32_t posted = 0, result = 0;
    probe_swd_result status = probe_swd_transfer_retry(backend, true, true, address, &posted, attempts);
    if (status != PROBE_SWD_OK) return status;
    status = probe_swd_transfer_retry(backend, false, true, 12, &result, attempts);
    if (status == PROBE_SWD_OK) *value = result;
    return status;
}

probe_swd_result probe_swd_select(const probe_swd_backend *backend) {
    if (!backend || !backend->write_bit || !backend->release) return PROBE_SWD_INVALID;
    probe_swd_result result = PROBE_SWD_IO;
    for (unsigned index = 0; index < SWD_RESET_CLOCKS / 32; ++index)
        if (!write_bits(backend, UINT32_MAX, 32)) goto done;
    if (!write_bits(backend, UINT16_C(0xe79e), 16)) goto done;
    for (unsigned index = 0; index < SWD_RESET_CLOCKS / 32; ++index)
        if (!write_bits(backend, UINT32_MAX, 32)) goto done;
    if (!idle_before_stop(backend)) goto done;
    result = PROBE_SWD_OK;
done:
    backend->release(backend->context);
    return result;
}

probe_swd_result probe_swd_select_v2(const probe_swd_backend *backend, uint32_t targetsel) {
    if (!backend || !backend->write_bit || !backend->release) return PROBE_SWD_INVALID;
    if (targetsel && (!backend->read_bit || !backend->turnaround)) return PROBE_SWD_INVALID;
    probe_swd_result result = PROBE_SWD_IO;
    // Arm ADIv5.2/v6: force Dormant from JTAG/SWD, then Dormant-to-SWD selection alert.
    for (unsigned index = 0; index < SWD_RESET_CLOCKS / 32; ++index)
        if (!write_bits(backend, UINT32_MAX, 32)) goto done;
    if (!write_bits(backend, UINT16_C(0xe7bcu), 16)) goto done;
    for (unsigned index = 0; index < SWD_RESET_CLOCKS / 32; ++index)
        if (!write_bits(backend, UINT32_MAX, 32)) goto done;
    if (!write_bits(backend, UINT16_C(0xe3bcu), 16)) goto done;
    if (!write_bits(backend, 0xffu, 8)) goto done;
    static const uint32_t alert[4] = {0x6209f392u, 0x86852d95u, 0xe3ddafe9u, 0x19bc0ea2u};
    for (unsigned index = 0; index < 4; ++index)
        if (!write_bits(backend, alert[index], 32)) goto done;
    if (!write_bits(backend, 0x1a0u, 12)) goto done;
    for (unsigned index = 0; index < SWD_RESET_CLOCKS / 32; ++index)
        if (!write_bits(backend, UINT32_MAX, 32)) goto done;
    if (!idle_before_stop(backend)) goto done;
    if (targetsel) {
        uint32_t ignored = 0;
        // DP.TARGETSEL write (AP=0, RnW=0, A=0x0C -> 0x99): target does not drive ACK.
        if (!write_bits(backend, 0x99u, 8)) goto done;
        if (!backend->turnaround(backend->context, true)) goto done;
        if (!read_bits(backend, &ignored, 3)) goto done;
        if (!backend->turnaround(backend->context, false)) goto done;
        if (!write_bits(backend, targetsel, 32) || !write_bits(backend, parity32(targetsel), 1)) goto done;
        if (!idle_before_stop(backend)) goto done;
    }
    result = PROBE_SWD_OK;
done:
    backend->release(backend->context);
    return result;
}