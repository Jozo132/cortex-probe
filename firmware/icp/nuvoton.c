#include "nuvoton.h"

#include "pico/stdlib.h"
#include <string.h>

/* Standard NuMicro 8051 ICP framing and delays corroborated by the
   MIT-licensed NuMicro-8051-prog implementation (N. Lita, S. Markgraf).
   See docs/n76e003-icp.md for the source and qualified device. */
enum {
    ICP_OWNER = 24,
    BIT_US = 2,
    ENTRY_US = 60,
    N76E003_ID = 0x3650,
    PAGE_SIZE = 128,
    FLASH_SIZE = 18 * 1024,
    READ_FLASH = 0x00,
    READ_COMPANY_ID = 0x0b,
    READ_DEVICE_ID = 0x0c,
    PROGRAM_FLASH = 0x21,
    ERASE_PAGE = 0x22,
    ERASE_ALL = 0x26,
    CONFIG_ADDRESS = 0x30000,
    CONFIG_BYTES = 5,
    ERASE_ALL_OPERAND = 0x3a5a5,
    NUVOTON_CID = 0xda,
    CONFIG_UNLOCKED = 1u << 1,
};

static struct {
    uint8_t data, clock, reset;
    bool active, entered, unlocked;
} icp;

static void reset_level(bool high) {
    // Open drain. The lease enables a weak pull-up on the probe side.
    gpio_set_dir(icp.reset, high ? GPIO_IN : GPIO_OUT);
}

static bool wait_reset_high(void) {
    uint64_t deadline = time_us_64() + 50000;
    while (!gpio_get(icp.reset)) {
        if (time_us_64() >= deadline) return false;
        tight_loop_contents();
    }
    return true;
}

static void pulse(unsigned low_us, unsigned high_us) {
    busy_wait_us_32(low_us);
    gpio_put(icp.clock, true);
    busy_wait_us_32(high_us);
    gpio_put(icp.clock, false);
}

static void send_bits(uint32_t value, unsigned count, unsigned delay) {
    gpio_set_dir(icp.data, GPIO_OUT);
    while (count) {
        gpio_put(icp.data, (value >> --count) & 1u);
        pulse(delay, delay);
    }
}

static void send_command(uint8_t command, uint32_t address) { send_bits(address << 6 | command, 24, BIT_US); }

static uint8_t read_byte(bool end) {
    uint8_t value = 0;
    gpio_set_dir(icp.data, GPIO_IN);
    busy_wait_us_32(BIT_US);
    for (unsigned bit = 0; bit < 8; ++bit) {
        busy_wait_us_32(BIT_US);
        value = (uint8_t)(value << 1 | gpio_get(icp.data));
        pulse(0, BIT_US);
    }
    busy_wait_us_32(BIT_US);
    gpio_put(icp.data, end);
    gpio_set_dir(icp.data, GPIO_OUT);
    pulse(BIT_US, BIT_US);
    busy_wait_us_32(BIT_US);
    gpio_put(icp.data, false);
    return value;
}

static void write_byte(uint8_t value, bool end, unsigned prepare, unsigned hold) {
    send_bits(value, 8, BIT_US);
    gpio_put(icp.data, end);
    busy_wait_us_32(prepare);
    gpio_put(icp.clock, true);
    busy_wait_us_32(hold);
    gpio_put(icp.data, false);
    gpio_put(icp.clock, false);
}

static void read_flash(uint32_t addr, uint8_t *output, unsigned count) {
    send_command(READ_FLASH, addr);
    for (unsigned i = 0; i < count; ++i) output[i] = read_byte(i + 1 == count);
}

static void erase_page(uint32_t address) {
    send_command(ERASE_PAGE, address);
    write_byte(0xff, true, 6000, 100);
}

static void program_bytes(uint32_t address, const uint8_t *bytes, unsigned count) {
    send_command(PROGRAM_FLASH, address);
    for (unsigned i = 0; i < count; ++i) write_byte(bytes[i], i + 1 == count, 25, 5);
}

static void leave_icp(void) {
    reset_level(true);
    if (!wait_reset_high()) return;
    busy_wait_us_32(5000);
    reset_level(false);
    busy_wait_us_32(10000);
    send_bits(0xf78f0u, 24, ENTRY_US);
    busy_wait_us_32(500);
    gpio_set_dir(icp.data, GPIO_IN);
    gpio_set_dir(icp.clock, GPIO_IN);
    reset_level(true);
    if (wait_reset_high()) busy_wait_us_32(1000);
}

void probe_nuvoton_icp_release(probe_resources *resources) {
    if (!icp.active) return;
    if (icp.entered) leave_icp();
    const uint8_t pins[] = {icp.data, icp.clock, icp.reset};
    for (unsigned i = 0; i < sizeof pins; ++i) {
        gpio_set_dir(pins[i], GPIO_IN);
        gpio_disable_pulls(pins[i]);
    }
    probe_release_resources(resources, ICP_OWNER);
    icp.active = icp.entered = icp.unlocked = false;
}

static uint16_t begin(probe_resources *resources, uint8_t data, uint8_t clock, uint8_t reset, uint8_t *reply) {
    if (data > 17 || clock > 17 || reset > 17 || data == clock || data == reset || clock == reset) return STATUS_INVALID;
    const probe_claim claims[] = {{RES_DEBUG, 0, true}, {RES_GPIO, data, true}, {RES_GPIO, clock, true}, {RES_GPIO, reset, true}};
    if (!probe_claim_resources(resources, ICP_OWNER, claims, sizeof claims / sizeof claims[0])) return STATUS_CONFLICT;

    icp.data = data;
    icp.clock = clock;
    icp.reset = reset;
    icp.active = true;
    const uint8_t pins[] = {data, clock, reset};
    for (unsigned i = 0; i < sizeof pins; ++i) {
        gpio_init(pins[i]);
        gpio_disable_pulls(pins[i]);
        gpio_set_drive_strength(pins[i], GPIO_DRIVE_STRENGTH_2MA);
        gpio_set_oeover(pins[i], GPIO_OVERRIDE_NORMAL);
        gpio_put(pins[i], false);
    }
    gpio_pull_up(reset);
    gpio_set_dir(clock, GPIO_OUT);
    for (unsigned bit = 25; bit;) {
        reset_level((0x9e1cb6u >> --bit) & 1u);
        busy_wait_us_32(10000);
    }
    reset_level(false);
    busy_wait_us_32(100);
    send_bits(0x5aa503u, 24, ENTRY_US);
    icp.entered = true;
    busy_wait_us_32(10);
    send_command(READ_DEVICE_ID, 0);
    uint8_t low = read_byte(false);
    uint16_t device = (uint16_t)((uint16_t)read_byte(true) << 8 | low);
    if (device != N76E003_ID) return STATUS_ICP_NO_RESPONSE;
    send_command(READ_COMPANY_ID, 0);
    uint8_t company = read_byte(true);
    if (company != NUVOTON_CID) return STATUS_ICP_NO_RESPONSE;

    probe_put16(reply, device);
    read_flash(CONFIG_ADDRESS, reply + 2, CONFIG_BYTES);
    icp.unlocked = (reply[2] & CONFIG_UNLOCKED) != 0;
    reply[2 + CONFIG_BYTES] = company;
    return 0;
}

static uint16_t configure(const uint8_t *bytes) {
    // CONFIG3 and the unused bits in the other bytes are reserved.
    static const uint8_t writable[] = {0xb6, 0x07, 0xbc, 0, 0xf0};
    uint8_t current[CONFIG_BYTES];
    read_flash(CONFIG_ADDRESS, current, sizeof current);
    for (unsigned i = 0; i < sizeof current; ++i) {
        if ((bytes[i] ^ current[i]) & ~writable[i]) return STATUS_INVALID;
    }
    if (!(bytes[0] & 0x80) && (bytes[1] & 7) == 7) return STATUS_INVALID;
    if (!memcmp(bytes, current, sizeof current)) return 0;

    erase_page(CONFIG_ADDRESS);
    program_bytes(CONFIG_ADDRESS, bytes, CONFIG_BYTES);
    read_flash(CONFIG_ADDRESS, current, sizeof current);
    return memcmp(bytes, current, sizeof current) ? STATUS_ICP_VERIFY : 0;
}

uint16_t probe_nuvoton_icp_command(probe_session *session, uint8_t data, uint8_t clock, uint8_t reset, const probe_packet *request,
                                   uint8_t *reply, uint32_t *size) {
    if (request->command == CMD_ICP_BEGIN) {
        uint16_t status = begin(&session->resources, data, clock, reset, reply);
        if (!status) *size = 2 + CONFIG_BYTES + 1;
        return status;
    }
    if (!icp.active || !icp.entered) return STATUS_DENIED;
    if (request->command == CMD_ICP_ERASE_ALL) {
        if (request->size) return STATUS_INVALID;
        send_command(ERASE_ALL, ERASE_ALL_OPERAND);
        write_byte(0xff, true, 65000, 1000);
        return 0;
    }
    if (!icp.unlocked) return STATUS_DENIED;
    if (request->command == CMD_ICP_CONFIG) {
        return request->size == CONFIG_BYTES ? configure(request->payload) : STATUS_INVALID;
    }
    if (request->size < 2) return STATUS_INVALID;
    uint16_t address = probe_get16(request->payload);
    switch (request->command) {
        case CMD_ICP_READ: {
            if (request->size != 4) return STATUS_INVALID;
            unsigned count = probe_get16(request->payload + 2);
            if (!count || count > 256 || (uint32_t)address + count > FLASH_SIZE) return STATUS_INVALID;
            read_flash(address, reply, count);
            *size = count;
            return 0;
        }
        case CMD_ICP_ERASE:
            if (request->size != 2 || address % PAGE_SIZE || address >= FLASH_SIZE) return STATUS_INVALID;
            erase_page(address);
            return 0;
        case CMD_ICP_WRITE: {
            unsigned count = request->size - 2;
            if (!count || count > PAGE_SIZE || (uint32_t)address + count > FLASH_SIZE || address % PAGE_SIZE + count > PAGE_SIZE)
                return STATUS_INVALID;
            program_bytes(address, request->payload + 2, count);
            return 0;
        }
        default: return STATUS_UNSUPPORTED;
    }
}
