#include "wire.h"

#include <string.h>

uint16_t probe_get16(const uint8_t *data) {
    return (uint16_t)(data[0] | (uint16_t)data[1] << 8);
}

uint32_t probe_get32(const uint8_t *data) {
    return probe_get16(data) | (uint32_t)probe_get16(data + 2) << 16;
}

void probe_put16(uint8_t *data, uint16_t value) {
    data[0] = (uint8_t)value;
    data[1] = (uint8_t)(value >> 8);
}

void probe_put32(uint8_t *data, uint32_t value) {
    probe_put16(data, (uint16_t)value);
    probe_put16(data + 2, (uint16_t)(value >> 16));
}

uint32_t PROBE_TIME_CRITICAL(probe_crc32_extend)(uint32_t previous, const uint8_t *data, size_t size) {
    static const uint32_t nibbles[] = {0x00000000, 0x1db71064, 0x3b6e20c8, 0x26d930ac,
        0x76dc4190, 0x6b6b51f4, 0x4db26158, 0x5005713c, 0xedb88320, 0xf00f9344,
        0xd6d6a3e8, 0xcb61b38c, 0x9b64c2b0, 0x86d3d2d4, 0xa00ae278, 0xbdbdf21c};
    uint32_t crc = ~previous;
    while (size--) {
        crc ^= *data++;
        crc = (crc >> 4) ^ nibbles[crc & 15u];
        crc = (crc >> 4) ^ nibbles[crc & 15u];
    }
    return ~crc;
}

uint32_t PROBE_TIME_CRITICAL(probe_crc32)(const uint8_t *data, size_t size) {
    return probe_crc32_extend(0, data, size);
}

size_t PROBE_TIME_CRITICAL(probe_encode)(const probe_packet *packet, uint8_t frame[PROBE_MAX_FRAME]) {
    if (packet->size > PROBE_MAX_PAYLOAD || (packet->size && !packet->payload)) {
        return 0;
    }
    uint8_t raw[PROBE_MAX_RAW];
    raw[0] = packet->version;
    raw[1] = packet->flags;
    probe_put16(raw + 2, packet->command);
    probe_put32(raw + 4, packet->id);
    probe_put32(raw + 8, packet->size);
    for (size_t i = 0; i < packet->size; ++i) {
        ((volatile uint8_t *)raw)[12 + i] = packet->payload[i];
    }
    size_t body = 12 + packet->size;
    probe_put32(raw + body, probe_crc32(raw, body));
    size_t marker = 0, used = 1;
    uint8_t code = 1;
    for (size_t index = 0; index < body + 4; ++index) {
        if (raw[index]) {
            frame[used++] = raw[index];
            ++code;
        }
        if (!raw[index] || code == 255) {
            frame[marker] = code;
            marker = used++;
            code = 1;
        }
    }
    frame[marker] = code;
    frame[used++] = 0;
    return used;
}

static size_t PROBE_TIME_CRITICAL(decode)(probe_rx *rx, size_t length) {
    size_t used = 0;
    uint8_t remaining = 0;
    bool insert_zero = false;
    for (size_t offset = 0; offset < length; ++offset) {
        uint8_t byte = rx->bytes[offset];
        if (!byte) {
            return 0;
        }
        if (!remaining) {
            if (insert_zero) {
                if (used == sizeof(rx->raw)) {
                    return 0;
                }
                rx->raw[used++] = 0;
            }
            remaining = (uint8_t)(byte - 1u);
            insert_zero = (byte != 255u);
        } else {
            if (used == sizeof(rx->raw)) {
                return 0;
            }
            rx->raw[used++] = byte;
            --remaining;
        }
    }
    return remaining ? 0 : used;
}

probe_rx_result PROBE_TIME_CRITICAL(probe_receive)(probe_rx *rx, uint8_t byte, probe_packet *packet) {
    if (byte) {
        if (!rx->discard) {
            if (rx->used == sizeof(rx->bytes)) {
                rx->discard = true;
            } else {
                rx->bytes[rx->used++] = byte;
            }
        }
        return PROBE_RX_MORE;
    }
    size_t encoded = rx->used;
    rx->used = 0;
    if (rx->discard) {
        rx->discard = false;
        return PROBE_RX_INVALID;
    }
    if (!encoded) {
        return PROBE_RX_MORE;
    }
    size_t size = decode(rx, encoded);
    const uint8_t *raw = rx->raw;
    if (size < 16 || probe_get32(raw + 8) != size - 16 ||
        probe_get32(raw + size - 4) != probe_crc32(raw, size - 4)) {
        return PROBE_RX_INVALID;
    }
    *packet = (probe_packet){raw[0], raw[1], probe_get16(raw + 2),
                            probe_get32(raw + 4), (uint32_t)(size - 16), raw + 12};
    return PROBE_RX_PACKET;
}