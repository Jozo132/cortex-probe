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

bool probe_macro_validate(const uint8_t *package, size_t size, uint32_t load_address) {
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