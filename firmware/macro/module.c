#include "macro/module.h"
#include "protocol/wire.h"
#include <string.h>

static bool valid_name(const uint8_t *name) {
    size_t length = 0;
    while (length < 16 && name[length]) {
        uint8_t character = name[length++];
        if (!((character >= 'a' && character <= 'z') || (character >= 'A' && character <= 'Z') ||
              (character >= '0' && character <= '9') || character == '_' || character == '-')) return false;
    }
    if (!length || length == 16) return false;
    while (length < 16) if (name[length++]) return false;
    return true;
}

static bool valid_v3(const uint8_t *package, size_t size, uint32_t load_address) {
    bool module = !memcmp(package, "MOD4", 4);
    uint16_t capability = size >= 8 ? probe_get16(package + 6) : 0;
    if (size < MACRO_V3_FIXED_HEADER + 2 || probe_get16(package + 4) != (module ? 4 : MACRO_V3_ABI) ||
        (module && capability != MACRO_V3_HIL) ||
        (capability != MACRO_V3_CAPTURE && capability != MACRO_V3_EDGES && capability != MACRO_V3_TIMED &&
         capability != MACRO_V3_HIL) ||
        probe_get32(package + 8) != load_address ||
        !probe_get32(package + 12) || !valid_name(package + 16) || (package[55] & 15) > (module ? 7 : 0) ||
        (package[55] >> 4) > (module ? 4 : 0)) return false;
    uint32_t code = probe_get32(package + 32), entry = probe_get32(package + 36);
    uint32_t initial = probe_get32(package + 40), data = probe_get32(package + 44);
    uint32_t endpoints = package[52], parameters = package[53], results = package[54];
    uint32_t samples = probe_get32(package + 56), header = probe_get32(package + 60);
    if ((!module && !endpoints) || endpoints > (module ? MODULE_ENDPOINT_LIMIT : capability == MACRO_V3_EDGES ? MACRO_V3_EDGE_LIMIT : MACRO_V3_ENDPOINT_LIMIT) ||
        (capability == MACRO_V3_TIMED && endpoints != 2) || parameters > MACRO_V3_FIELD_LIMIT ||
        results > MACRO_V3_FIELD_LIMIT || header != MACRO_V3_FIXED_HEADER + (package[55] & 240) + endpoints * MACRO_V3_ENDPOINT_BYTES +
        (parameters + results) * MACRO_V3_FIELD_BYTES || header > size || code < 2 || code > MACRO_V3_IMAGE_LIMIT ||
        (entry & 1u) || entry > code - 2 || initial > data || data > MACRO_V3_DATA_LIMIT ||
        code + initial != size - header || !samples || samples > 4096 ||
        probe_get32(package + 48) != probe_crc32(package + header, code + initial)) return false;
    size_t offset = MACRO_V3_FIXED_HEADER;
    unsigned hil_input = 0;
    bool hil_output = false;
    for (uint32_t index = 0; index < endpoints; ++index, offset += MACRO_V3_ENDPOINT_BYTES) {
        uint32_t type = capability == MACRO_V3_TIMED ? (index ? MACRO_V3_TIMED : MACRO_V3_EDGES) : capability;
        uint32_t actual = probe_get32(package + offset + 16);
        if (capability == MACRO_V3_HIL) {
            if (actual == MACRO_V3_CAPTURE) ++hil_input;
            else if (actual == MACRO_V3_TIMED) hil_output = true;
            else return false;
        } else if (actual != type) return false;
        if (!valid_name(package + offset)) return false;
        for (uint32_t previous = 0; previous < index; ++previous)
            if (!memcmp(package + offset, package + MACRO_V3_FIXED_HEADER + previous * MACRO_V3_ENDPOINT_BYTES, 16)) return false;
    }
    if (module && (package[55] & 2) && (!hil_input || hil_input > MACRO_V3_EDGE_LIMIT)) return false;
    if ((package[55] & 4) && ((package[55] >> 4) || endpoints != hil_input + 2 ||
        (hil_input && !(package[55] & 2)))) return false;
    if (!module && capability == MACRO_V3_HIL && (!hil_input || !hil_output)) return false;
    for (uint32_t group = 0; group < 2; ++group) {
        uint32_t count = group ? results : parameters;
        size_t first = offset;
        for (uint32_t index = 0; index < count; ++index, offset += MACRO_V3_FIELD_BYTES) {
            uint32_t type = probe_get32(package + offset + 16), low = probe_get32(package + offset + 20);
            uint32_t high = probe_get32(package + offset + 24);
            if (!valid_name(package + offset) || (type != MACRO_V3_U32 && type != MACRO_V3_I32) ||
                (type == MACRO_V3_U32 ? low > high : (int32_t)low > (int32_t)high)) return false;
            for (uint32_t previous = 0; previous < index; ++previous)
                if (!memcmp(package + offset, package + first + previous * MACRO_V3_FIELD_BYTES, 16)) return false;
        }
    }
    uint32_t used = 0;
    for (; offset < header; offset += 16) {
        const uint8_t *d = package + offset;
        uint32_t rate = probe_get32(d + 4);
        if (d[3] || probe_get32(d + 12)) return false;
        unsigned ports;
        switch (d[0]) {
            case 1:
                if (d[1] < 5 || d[1] > 8 || d[2] > 5 || rate < 1200 || rate > 1000000) return false;
                ports = 2;
                break;
            case 2:
                if (d[1] || d[2] > 1 || rate < 20 || rate > 1000000) return false;
                ports = 1;
                break;
            case 3: case 4:
                if (d[1] < 4 || d[1] > 16 || d[2] > 3 || rate < 10000 || rate > 10000000) return false;
                ports = d[0] == 3 && d[11] == 255 ? 3 : 4;
                break;
            default: return false;
        }
        for (unsigned j = 0; j < 4; ++j) {
            unsigned index = d[8+j];
            if (j >= ports) {
                if (index != 255) return false;
                continue;
            }
            if (index >= endpoints || (used & (1u << index))) return false;
            used |= 1u << index;
            bool input = (d[0] != 2 && !j) || (d[0] == 4 && j >= 2);
            if (probe_get32(package + 80 + index * 20) != (input ? MACRO_V3_CAPTURE : MACRO_V3_TIMED)) return false;
        }
    }
    return true;
}

bool probe_macro_validate(const uint8_t *package, size_t size, uint32_t load_address) {
    if (size >= 4 && (!memcmp(package, "MAC3", 4) || !memcmp(package, "MOD4", 4))) return valid_v3(package, size, load_address);
    if (size < MACRO_HEADER_SIZE + 2 || size > MACRO_TIMED_HEADER_SIZE + MACRO_IMAGE_LIMIT ||
        memcmp(package, "MAC1", 4) || probe_get32(package + 8) != load_address ||
        !probe_get32(package + 12) || !valid_name(package + 16) || !valid_name(package + 32)) return false;
    uint16_t abi = probe_get16(package + 4), caps = probe_get16(package + 6);
    size_t header = MACRO_HEADER_SIZE;
    if (abi == MACRO_TIMED_ABI && caps == MACRO_TIMED_DIGITAL) {
        header = MACRO_TIMED_HEADER_SIZE;
        if (size < header + 2 || !valid_name(package + MACRO_HEADER_SIZE) ||
            !memcmp(package + 32, package + MACRO_HEADER_SIZE, 16)) return false;
    } else if (abi != MACRO_ABI || caps != MACRO_PASSIVE_DIGITAL) return false;
    uint32_t image_size = probe_get32(package + 48), entry = probe_get32(package + 52);
    uint32_t samples = probe_get32(package + 56);
    return image_size <= MACRO_IMAGE_LIMIT && image_size == size - header && !(entry & 1u) && entry <= image_size - 2 &&
           samples && samples <= 4096 && probe_get32(package + 60) == probe_crc32(package + header, image_size);
}