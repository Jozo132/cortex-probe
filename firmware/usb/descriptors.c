#include "tusb.h"

#include "pico/unique_id.h"

enum { STR_LANG, STR_MANUFACTURER, STR_PRODUCT, STR_SERIAL, STR_MASTER, STR_TUNNEL, STR_DAP };
enum { ITF_MASTER, ITF_MASTER_DATA, ITF_TUNNEL, ITF_TUNNEL_DATA, ITF_DAP, ITF_COUNT };
enum { CONFIG_LEN = TUD_CONFIG_DESC_LEN + 2 * TUD_CDC_DESC_LEN + TUD_VENDOR_DESC_LEN };

static const tusb_desc_device_t device = {
    .bLength = sizeof(tusb_desc_device_t), .bDescriptorType = TUSB_DESC_DEVICE,
    .bcdUSB = 0x0200, .bDeviceClass = TUSB_CLASS_MISC, .bDeviceSubClass = MISC_SUBCLASS_COMMON,
    .bDeviceProtocol = MISC_PROTOCOL_IAD, .bMaxPacketSize0 = CFG_TUD_ENDPOINT0_SIZE,
    .idVendor = PROBE_USB_VID, .idProduct = PROBE_USB_PID, .bcdDevice = 0x0100,
    .iManufacturer = STR_MANUFACTURER, .iProduct = STR_PRODUCT, .iSerialNumber = STR_SERIAL,
    .bNumConfigurations = 1
};

static const uint8_t config[] = {
    TUD_CONFIG_DESCRIPTOR(1, ITF_COUNT, 0, CONFIG_LEN, 0, 100),
    TUD_CDC_DESCRIPTOR(ITF_MASTER, STR_MASTER, 0x81, 8, 0x02, 0x82, 64),
    TUD_CDC_DESCRIPTOR(ITF_TUNNEL, STR_TUNNEL, 0x83, 8, 0x04, 0x84, 64),
    TUD_VENDOR_DESCRIPTOR(ITF_DAP, STR_DAP, 0x05, 0x85, 64)
};
_Static_assert(sizeof(config) == CONFIG_LEN, "USB configuration length");

uint8_t const *tud_descriptor_device_cb(void) {
    return (const uint8_t *)&device;
}

uint8_t const *tud_descriptor_configuration_cb(uint8_t index) {
    return index == 0 ? config : NULL;
}

uint16_t const *tud_descriptor_string_cb(uint8_t index, uint16_t language) {
    (void)language;
    static const char *const strings[] = {NULL, "Cortex-probe", "Cortex-probe CMSIS-DAP",
        NULL, "Cortex-probe Master", "Cortex-probe Tunnel", "Cortex-probe CMSIS-DAP v2"};
    static uint16_t descriptor[32];
    char serial[2 * PICO_UNIQUE_BOARD_ID_SIZE_BYTES + 1];
    size_t count = 0;
    if (index == STR_LANG) {
        descriptor[1] = 0x0409;
        count = 1;
    } else if (index < sizeof(strings) / sizeof(strings[0])) {
        const char *text = strings[index];
        if (index == STR_SERIAL) {
            pico_get_unique_board_id_string(serial, sizeof(serial));
            text = serial;
        }
        while (*text && count < 31) {
            descriptor[++count] = (uint8_t)*text++;
        }
    } else {
        return NULL;
    }
    descriptor[0] = (TUSB_DESC_STRING << 8) | (uint16_t)(2 + 2 * count);
    return descriptor;
}