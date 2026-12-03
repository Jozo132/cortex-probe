#include "dap.h"

#include <string.h>

size_t probe_dap_reply(uint8_t packet[PROBE_DAP_SIZE], size_t size, const char *serial) {
    if (!size) {
        return 0;
    }
    if (packet[0] == 0x02 && size >= 2) {
        packet[1] = 0;
        return 2;
    }
    if (packet[0] == 0x03) {
        packet[1] = 0;
        return 2;
    }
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
        case 0xf0: packet[1] = 1; packet[2] = 0; return 3;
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