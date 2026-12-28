#include "dap.h"
#include "protocol/wire.h"

#include <string.h>

static uint8_t transfer_status(probe_swd_result result) {
    switch (result) {
        case PROBE_SWD_OK: return 1;
        case PROBE_SWD_WAIT: return 2;
        case PROBE_SWD_FAULT: return 4;
        default: return 8;
    }
}

static uint8_t transfer_word(const probe_dap_io *io, uint8_t request, uint32_t *value) {
    const unsigned attempts = io->config->wait_retries + 1u;
    const bool ap = (request & 1u) != 0, read = (request & 2u) != 0;
    uint8_t result = transfer_status(io->transfer(io->context, ap, read, request & 12u, value, attempts));
    if (result == 1 && ap) result = transfer_status(io->transfer(io->context, false, true, 12, value, attempts));
    return result;
}

static bool transfer_shape(const uint8_t *packet, size_t size, bool block, unsigned count) {
    size_t input = block ? 5u : 3u, output = block ? 4u : 3u;
    if (count > PROBE_DAP_SIZE) return false;
    for (unsigned index = 0; index < count; ++index) {
        if (!block && input == size) return false;
        const uint8_t request = block ? packet[4] : packet[input++];
        const bool read = (request & 2u) != 0;
        const bool match = (request & 16u) != 0, mask = (request & 32u) != 0;
        if ((request & 0xc0u) || (block && (match || mask)) || (match && (!read || mask)) || (mask && read))
            return false;
        if (!read || match) {
            if (size - input < 4) return false;
            input += 4;
        } else {
            output += 4;
            if (output > PROBE_DAP_SIZE) return false;
        }
    }
    return true;
}

static size_t transfers(uint8_t *packet, size_t size, const probe_dap_io *io, bool block) {
    uint8_t reply[PROBE_DAP_SIZE] = {packet[0]};
    const size_t header = block ? 4u : 3u;
    const size_t status = header - 1;
    size_t input = block ? 5u : 3u, output = header;
    unsigned completed = 0;
    reply[status] = 8;
    if (!io || size < input || packet[1] != 0) goto done;
    const unsigned count = block ? probe_get16(packet + 2) : packet[2];
    if (!transfer_shape(packet, size, block, count)) goto done;
    reply[status] = 0;
    for (unsigned index = 0; index < count; ++index) {
        const uint8_t request = block ? packet[4] : packet[input++];
        const bool read = (request & 2u) != 0;
        const bool match = (request & 16u) != 0, mask = (request & 32u) != 0;
        uint32_t value = 0;
        if (!read || match) {
            value = probe_get32(packet + input);
            input += 4;
        }
        if (mask) {
            io->config->match_mask = value;
            reply[status] = 1;
        } else if (match) {
            uint32_t match_value = value;
            for (unsigned retry = 0; retry <= io->config->match_retries; ++retry) {
                reply[status] = transfer_word(io, request, &value);
                if (reply[status] != 1 || (value & io->config->match_mask) == match_value) break;
                if (retry == io->config->match_retries) reply[status] = 0x11;
            }
        } else {
            reply[status] = transfer_word(io, request, &value);
            if (reply[status] == 1 && read) {
                probe_put32(reply + output, value);
                output += 4;
            }
        }
        if (reply[status] != 1) goto done;
        ++completed;
    }
done:
    if (block) probe_put16(reply + 1, (uint16_t)completed);
    else reply[1] = (uint8_t)completed;
    memcpy(packet, reply, output);
    return output;
}

size_t probe_dap_reply(uint8_t packet[PROBE_DAP_SIZE], size_t size, const char *serial, const probe_dap_io *io) {
    if (!size || size > PROBE_DAP_SIZE) {
        return 0;
    }
    if (packet[0] == 0x02 && size >= 2) {
        const uint8_t port = packet[1];
        packet[1] = io && port == 2 && io->jtag_connect && io->jtag_connect(io->context) ? 2 :
            io && port <= 1 && io->connect && io->connect(io->context) ? 1 : 0;
        return 2;
    }
    if (packet[0] == 0x03) {
        if (io && io->disconnect) io->disconnect(io->context);
        packet[1] = 0;
        return 2;
    }
    if (packet[0] == 0x14 && size >= 2 && io && io->jtag_sequence) {
        uint8_t capture[PROBE_DAP_SIZE - 2];
        size_t written = sizeof(capture);
        const bool ok = io->jtag_sequence(io->context, packet + 1, size - 1, capture, &written);
        packet[1] = ok ? 0 : 0xff;
        if (ok) memcpy(packet + 2, capture, written);
        return ok ? 2 + written : 2;
    }
    if (io && io->config) {
        bool ok;
        switch (packet[0]) {
            case 0x01: ok = size >= 3 && packet[1] <= 1; break;
            case 0x04:
                ok = size >= 6;
                if (ok) {
                    unsigned wait = probe_get16(packet + 2), match = probe_get16(packet + 4);
                    io->config->wait_retries = (uint16_t)(wait > 31 ? 31 : wait);
                    io->config->match_retries = (uint16_t)(match > 31 ? 31 : match);
                }
                break;
            case 0x05: return transfers(packet, size, io, false);
            case 0x06: return transfers(packet, size, io, true);
            case 0x07: ok = true; break;
            case 0x08:
                ok = false;
                if (size >= 6 && packet[1] == 0) {
                    uint32_t value = probe_get32(packet + 2);
                    ok = transfer_word(io, 0, &value) == 1;
                }
                break;
            case 0x10:
                packet[1] = io->pins(io->context);
                return 2;
            case 0x11: ok = size >= 5 && io->clock(io->context, probe_get32(packet + 1)); break;
            case 0x12: {
                unsigned bits = size >= 2 ? (packet[1] ? packet[1] : 256u) : 0;
                ok = bits && size >= 2u + (bits + 7u) / 8u && io->sequence(io->context, packet + 2, bits);
                break;
            }
            case 0x13: ok = size >= 2 && packet[1] == 0; break;
            default: goto info;
        }
        packet[1] = ok ? 0 : 0xff;
        return 2;
    }
info:
    if (packet[0] != 0 || size < 2) {
        packet[0] = 0xff;
        return 1;
    }
    const char *text = NULL;
    switch (packet[1]) {
        case 0x01: text = "Cortex-probe"; break;
        case 0x02: text = "Cortex-probe CMSIS-DAP"; break;
        case 0x03: text = serial; break;
        case 0x04: text = "2.1.0"; break;
        case 0x09: text = "0.1.0"; break;
        case 0xf0:
            packet[1] = 1;
            packet[2] = io ? (io->connect ? 1 : 0) | (io->jtag_connect ? 2 : 0) : 0;
            return 3;
        case 0xfe: packet[1] = 1; packet[2] = 1; return 3;
        case 0xff: packet[1] = 2; packet[2] = PROBE_DAP_SIZE; packet[3] = 0; return 4;
        default: break;
    }
    size_t count = text ? strlen(text) + 1 : 0;
    if (count > PROBE_DAP_SIZE - 2) {
        count = 0;
    }
    packet[1] = (uint8_t)count;
    if (count) {
        memcpy(packet + 2, text, count);
    }
    return 2 + count;
}
