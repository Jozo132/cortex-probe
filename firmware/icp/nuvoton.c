#include "nuvoton.h"

#include "hardware/clocks.h"
#include "hardware/dma.h"
#include "resource/pio_dma.h"
#include "pico/stdlib.h"
#include <string.h>

/* Standard NuMicro 8051 ICP framing and delays corroborated by the
   MIT-licensed NuMicro-8051-prog implementation (N. Lita, S. Markgraf).
   See docs/n76e003-icp.md for the source and qualified device. */
enum {
    ICP_OWNER = 24,
    OCD_PIO_OWNER = 25,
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
    bool ocd;
    probe_pio_dma wire;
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

static uint32_t ocd_commands[512];
static unsigned ocd_command_count;

/* OUT EXEC takes one cycle and executes the embedded instruction on the next. */
static void ocd_emit(uint16_t instruction) {
    unsigned word = ocd_command_count / 2;
    if (ocd_command_count++ & 1u) ocd_commands[word] |= (uint32_t)instruction << 16;
    else ocd_commands[word] = instruction;
}

static void ocd_hold(bool high, unsigned cycles) {
    while (cycles > 9) {
        unsigned chunk = cycles == 10 ? 8 : 9;
        ocd_emit(pio_encode_nop() | pio_encode_sideset_opt(1, high) | pio_encode_delay(chunk - 2));
        cycles -= chunk;
    }
    ocd_emit(pio_encode_nop() | pio_encode_sideset_opt(1, high) | pio_encode_delay(cycles - 2));
}

static void ocd_send(uint32_t value, unsigned count) {
    while (count) {
        ocd_emit(pio_encode_set(pio_pins, (value >> --count) & 1u));
        ocd_hold(false, 11);
        ocd_hold(true, 20);
    }
}

static void ocd_prefix(uint8_t selector, bool wake) {
    ocd_command_count = 0;
    ocd_emit(pio_encode_set(pio_pins, 1));
    ocd_emit(pio_encode_set(pio_pindirs, 1));
    if (wake) {
        ocd_send(1, 1);
        ocd_hold(true, 17);
    }
    ocd_send(0xfffffff1, 32);
    ocd_hold(true, 37);
    ocd_send(selector, 8);
    ocd_hold(true, 23);
}

static void ocd_finish(void) {
    ocd_emit(pio_encode_set(pio_pindirs, 0));
    ocd_emit(pio_encode_push(false, true));
    if (ocd_command_count & 1u) ocd_emit(pio_encode_nop());
}

static void ocd_prepare(uint8_t selector, uint16_t payload, unsigned read_bits, bool wake) {
    ocd_prefix(selector, wake);
    ocd_send(1, 1);
    if (read_bits) {
        ocd_emit(pio_encode_set(pio_pindirs, 0));
        for (unsigned bit = 0; bit < read_bits; ++bit) {
            ocd_hold(false, 11);
            ocd_hold(true, 6);
            ocd_emit(pio_encode_in(pio_pins, 1));
            ocd_hold(true, 14);
        }
        ocd_emit(pio_encode_set(pio_pins, 1));
        ocd_emit(pio_encode_set(pio_pindirs, 1));
        ocd_send(3, 2);
    } else ocd_send(payload, 9);
    ocd_finish();
}

static uint32_t ocd_run(unsigned read_bits, bool initial_clock, bool end_clock) {
    PIO pio = icp.wire.pio;
    if (!pio) return UINT32_MAX;
    unsigned sm = icp.wire.sms[0], channel = icp.wire.channels[0];
    const uint32_t clk_mask = 1u << icp.clock;
    const uint32_t pin_mask = clk_mask | (1u << icp.data);
    pio_sm_config config = pio_get_default_sm_config();
    sm_config_set_wrap(&config, icp.wire.offset, icp.wire.offset);
    sm_config_set_sideset(&config, 2, true, false);
    sm_config_set_sideset_pins(&config, icp.clock);
    sm_config_set_set_pins(&config, icp.data, 1);
    sm_config_set_in_pins(&config, icp.data);
    sm_config_set_in_shift(&config, true, false, 32);
    sm_config_set_out_shift(&config, true, true, 32);
    sm_config_set_clkdiv(&config, (float)clock_get_hz(clk_sys) / 20000000.0f);
    pio_sm_init(pio, sm, icp.wire.offset, &config);
    pio_sm_set_pins_with_mask(pio, sm, initial_clock ? clk_mask : 0, pin_mask);
    pio_sm_set_pindirs_with_mask(pio, sm, clk_mask, pin_mask);
    pio_gpio_init(pio, icp.clock);
    pio_gpio_init(pio, icp.data);
    dma_channel_config dma = dma_channel_get_default_config(channel);
    channel_config_set_read_increment(&dma, true);
    channel_config_set_write_increment(&dma, false);
    channel_config_set_dreq(&dma, pio_get_dreq(pio, sm, true));
    dma_channel_configure(channel, &dma, &pio->txf[sm], ocd_commands, ocd_command_count / 2, true);
    pio_sm_set_enabled(pio, sm, true);
    uint64_t deadline = time_us_64() + 2000;
    while (pio_sm_is_rx_fifo_empty(pio, sm) && time_us_64() < deadline) tight_loop_contents();
    uint32_t result = UINT32_MAX;
    if (!pio_sm_is_rx_fifo_empty(pio, sm)) {
        uint32_t value = pio_sm_get(pio, sm);
        result = read_bits ? value >> (32 - read_bits) : 0;
    }
    pio_sm_set_enabled(pio, sm, false);
    if (dma_channel_is_busy(channel)) dma_channel_abort(channel);
    gpio_set_dir(icp.data, GPIO_IN);
    gpio_put(icp.clock, end_clock);
    gpio_set_function(icp.data, GPIO_FUNC_SIO);
    gpio_set_function(icp.clock, GPIO_FUNC_SIO);
    return result;
}

static uint32_t ocd_read(uint8_t selector, unsigned count) {
    ocd_prepare(selector, 0, count, false);
    return ocd_run(count, true, true);
}

static bool ocd_control(uint16_t payload) {
    ocd_prepare(0x4a, payload, 0, false);
    return ocd_run(0, true, true) == 0;
}

static void ocd_send_lsb_byte(uint8_t value) {
    unsigned reversed = 0;
    for (unsigned i = 0; i < 8; ++i) {
        reversed = (reversed << 1) | (value & 1u);
        value >>= 1;
    }
    ocd_send(reversed, 8);
}

// Load one 8051 instruction in reverse byte order, then execute it under OCD.
static bool ocd_execute(uint8_t opcode, uint8_t first, uint8_t second) {
    ocd_prefix(0x6a, false);
    ocd_send(1, 1);
    ocd_send_lsb_byte(second);
    ocd_send_lsb_byte(first);
    ocd_send_lsb_byte(opcode);
    ocd_send(3, 2);
    ocd_hold(true, 37);
    ocd_send(0x4a, 8);
    ocd_hold(true, 23);
    ocd_send(0x3b3, 10);
    ocd_finish();
    return ocd_run(0, true, true) == 0;
}

static void ocd_send_lsb(uint32_t value, unsigned count) {
    uint32_t reversed = 0;
    for (unsigned i = 0; i < count; ++i) reversed |= ((value >> i) & 1u) << (count - 1 - i);
    ocd_send(reversed, count);
}

// Hardware breakpoint frames recovered from Nu-Link captures: 0x7a loads one slot
// (1, slot, CODE address, 0000, 11) and 0x5a writes the 16-bit enable mask (1, mask, 11).
static bool ocd_breakpoint_mask(uint16_t mask) {
    ocd_prefix(0x5a, false);
    ocd_send(1, 1);
    ocd_send_lsb(mask, 16);
    ocd_send(3, 2);
    ocd_finish();
    return ocd_run(0, true, true) == 0;
}

static bool ocd_breakpoint(unsigned slot, uint16_t address, uint16_t mask) {
    ocd_prefix(0x7a, false);
    ocd_send(1, 1);
    ocd_send_lsb(slot, 4);
    ocd_send_lsb(address, 16);
    ocd_send(0, 4);
    ocd_send(3, 2);
    ocd_hold(true, 37);
    ocd_send(0x5a, 8);
    ocd_hold(true, 23);
    ocd_send(1, 1);
    ocd_send_lsb(mask, 16);
    ocd_send(3, 2);
    ocd_finish();
    return ocd_run(0, true, true) == 0;
}

static bool ocd_get_acc(uint8_t *value) {
    uint32_t result = ocd_read(0x60, 8);
    if (result > UINT8_MAX) return false;
    *value = (uint8_t)result;
    return true;
}

static bool ocd_get_direct(uint8_t address, uint8_t *value) {
    return ocd_execute(0xe5, address, 0) && ocd_get_acc(value); // MOV A,direct
}

static bool claim_ocd_wire(probe_resources *resources) {
    static const uint16_t commands[] = {0x60f0}; /* OUT EXEC, 16 */
    static const pio_program_t program = {.instructions = commands, .length = 1, .origin = -1};
    return probe_pio_dma_claim(resources, &icp.wire, OCD_PIO_OWNER, &program, 1, 1, NULL, 0);
}

static void send_icp_exit(void) {
    send_bits(0xf78f0u, 24, ENTRY_US);
    busy_wait_us_32(500);
    gpio_set_dir(icp.data, GPIO_IN);
    gpio_set_dir(icp.clock, GPIO_IN);
    reset_level(true);
    if (wait_reset_high()) busy_wait_us_32(1000);
}

static void leave_icp(void) {
    reset_level(true);
    if (!wait_reset_high()) return;
    busy_wait_us_32(5000);
    reset_level(false);
    busy_wait_us_32(10000);
    send_icp_exit();
}

static void leave_ocd(void) {
    ocd_control(0x003);
    gpio_put(icp.clock, false);
    gpio_put(icp.data, false);
    gpio_set_dir(icp.data, GPIO_OUT);
    uint64_t guard_end = time_us_64() + 2000;

    // The adapter clocks four 24-bit groups before asserting reset for the slow key.
    ocd_command_count = 0;
    ocd_emit(pio_encode_set(pio_pins, 0));
    ocd_emit(pio_encode_set(pio_pindirs, 1));
    for (unsigned bit = 0; bit < 96; ++bit) {
        ocd_emit(pio_encode_set(pio_pins, bit >= 48));
        ocd_hold(false, bit && bit % 24 == 0 ? 54 : 34);
        ocd_hold(true, 21);
    }
    ocd_emit(pio_encode_set(pio_pins, 0) | pio_encode_sideset_opt(1, 0));
    ocd_emit(pio_encode_push(false, true));
    if (ocd_command_count & 1u) ocd_emit(pio_encode_nop());
    while (time_us_64() < guard_end) tight_loop_contents();
    ocd_run(0, false, false);

    gpio_put(icp.data, false);
    gpio_set_dir(icp.data, GPIO_OUT);
    busy_wait_us_32(8);
    reset_level(false);
    busy_wait_us_32(10000);
    send_icp_exit();
}

void probe_nuvoton_icp_release(probe_resources *resources) {
    if (!icp.active) return;
    if (icp.ocd) leave_ocd();
    else if (icp.entered) leave_icp();
    probe_pio_dma_release(resources, &icp.wire);
    const uint8_t pins[] = {icp.data, icp.clock, icp.reset};
    for (unsigned i = 0; i < sizeof pins; ++i) {
        gpio_set_dir(pins[i], GPIO_IN);
        gpio_disable_pulls(pins[i]);
    }
    probe_release_resources(resources, ICP_OWNER);
    icp.active = icp.entered = icp.unlocked = icp.ocd = false;
}

static uint16_t claim_pins(probe_resources *resources, uint8_t data, uint8_t clock, uint8_t reset) {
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
    return 0;
}

static uint16_t begin(probe_resources *resources, uint8_t data, uint8_t clock, uint8_t reset, uint8_t *reply) {
    uint16_t status = claim_pins(resources, data, clock, reset);
    if (status) return status;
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

static uint16_t ocd_state(uint8_t *reply, uint32_t *size) {
    uint32_t state = ocd_read(0x70, 5);
    // Bit 4 reports halted. The remaining bits are returned raw as the stop cause.
    if (state > 0x1f || (state && !(state & 0x10))) return STATUS_ICP_NO_RESPONSE;
    reply[0] = (state & 0x10) != 0;
    uint32_t pc = reply[0] ? ocd_read(0x50, 20) : 0;
    if (pc > 0xffff) return STATUS_ICP_NO_RESPONSE;
    probe_put16(reply + 1, (uint16_t)pc);
    reply[3] = (uint8_t)state;
    *size = 4;
    return 0;
}

static uint16_t ocd_wait_for(bool halted, uint8_t *reply, uint32_t *size) {
    const uint64_t deadline = time_us_64() + 20000;
    do {
        uint16_t status = ocd_state(reply, size);
        if (!status && (reply[0] != 0) == halted) return 0;
        busy_wait_us_32(250);
    } while (time_us_64() < deadline);
    *size = 0;
    return STATUS_ICP_NO_RESPONSE;
}

static const uint8_t ocd_register_sfrs[] = {0xd0, 0x81, 0xf0, 0xe0, 0x82, 0x83};

static uint16_t ocd_registers(uint8_t *reply, uint32_t *size, uint16_t pc) {
    uint8_t acc;
    if (!ocd_get_acc(&acc)) return STATUS_ICP_NO_RESPONSE;
    probe_put16(reply, pc);
    bool ok = true;
    for (unsigned i = 0; ok && i < sizeof ocd_register_sfrs; ++i) {
        if (ocd_register_sfrs[i] == 0xe0) reply[2 + i] = acc;
        else ok = ocd_get_direct(ocd_register_sfrs[i], &reply[2 + i]);
    }
    for (unsigned i = 0; ok && i < 8; ++i)
        ok = ocd_execute((uint8_t)(0xe8 + i), 0, 0) && ocd_get_acc(&reply[8 + i]);
    if (!ocd_execute(0x74, acc, 0) || !ok) return STATUS_ICP_NO_RESPONSE;
    *size = 16;
    return 0;
}

enum { OCD_DATA, OCD_IDATA, OCD_XDATA, OCD_SFR0, OCD_SFR1, OCD_RAM_MAX = 16 };

static uint16_t ocd_ram(const probe_packet *request, uint8_t *reply, uint32_t *size) {
    const uint8_t *p = request->payload;
    const bool write = request->command == CMD_OCD_WRITE_RAM;
    unsigned space = p[0];
    unsigned address = probe_get16(p + 1);
    unsigned count = p[3];
    if (space > OCD_SFR1 || !count || count > OCD_RAM_MAX || request->size != 4 + (write ? count : 0))
        return STATUS_INVALID;
    const unsigned limits[] = {128, 256, 768, 128, 128};
    if (address + count > limits[space]) return STATUS_INVALID;

    uint8_t acc, saved_r0 = 0, dpl = 0, dph = 0;
    if (!ocd_get_acc(&acc)) return STATUS_ICP_NO_RESPONSE;
    if (space >= OCD_SFR0) {
        // SFR access through direct addressing. ACC is substituted from the saved value, and
        // SFRS (0x91) is selected and restored around page 1 accesses.
        uint8_t sfrs = 0;
        bool ok = true;
        const bool paged = space == OCD_SFR1;
        if (paged) ok = ocd_get_direct(0x91, &sfrs) && ocd_execute(0x75, 0x91, 1);
        for (unsigned i = 0; ok && i < count; ++i) {
            uint8_t sfr = (uint8_t)(0x80 + address + i);
            if (sfr == 0xe0 && !paged) {
                if (write) acc = p[4 + i];
                else reply[i] = acc;
            } else ok = write ? ocd_execute(0x75, sfr, p[4 + i]) : ocd_get_direct(sfr, &reply[i]);
        }
        if (paged) ok = ocd_execute(0x75, 0x91, sfrs) && ok;
        if (!ocd_execute(0x74, acc, 0) || !ok) return STATUS_ICP_NO_RESPONSE;
        *size = write ? 0 : count;
        return 0;
    }
    bool indirect = space == OCD_IDATA && address + count > 128;
    bool external = space == OCD_XDATA;
    bool save_indirect = !indirect || (ocd_execute(0xe8, 0, 0) && ocd_get_acc(&saved_r0));
    bool save_external = !external || (ocd_get_direct(0x82, &dpl) && ocd_get_direct(0x83, &dph));
    bool ok = save_indirect && save_external;
    for (unsigned i = 0; ok && i < count; ++i) {
        unsigned location = address + i;
        if (external) {
            ok = ocd_execute(0x90, (uint8_t)(location >> 8), (uint8_t)location);
            if (ok) ok = write ? ocd_execute(0x74, p[4 + i], 0) && ocd_execute(0xf0, 0, 0)
                               : ocd_execute(0xe0, 0, 0) && ocd_get_acc(&reply[i]);
        } else if (location >= 128) {
            ok = ocd_execute(0x78, (uint8_t)location, 0);
            if (ok) ok = write ? ocd_execute(0x76, p[4 + i], 0)
                               : ocd_execute(0xe6, 0, 0) && ocd_get_acc(&reply[i]);
        } else {
            ok = write ? ocd_execute(0x75, (uint8_t)location, p[4 + i])
                       : ocd_get_direct((uint8_t)location, &reply[i]);
        }
    }
    if (indirect && save_indirect) ok = ocd_execute(0x78, saved_r0, 0) && ok;
    if (external && save_external) ok = ocd_execute(0x90, dph, dpl) && ok;
    if (!ocd_execute(0x74, acc, 0) || !ok) return STATUS_ICP_NO_RESPONSE;
    *size = write ? 0 : count;
    return 0;
}

static uint16_t ocd_extra_command(const probe_packet *request, uint8_t *reply, uint32_t *size, uint16_t pc) {
    const uint8_t *p = request->payload;
    switch (request->command) {
        case CMD_OCD_BP_MASK:
            if (request->size != 2) return STATUS_INVALID;
            return ocd_breakpoint_mask(probe_get16(p)) ? 0 : STATUS_ICP_NO_RESPONSE;
        case CMD_OCD_BREAKPOINT:
            if (request->size != 6 || p[0] > 7 || probe_get16(p + 1) >= FLASH_SIZE) return STATUS_INVALID;
            return ocd_breakpoint(p[0], probe_get16(p + 1), probe_get16(p + 3)) ? 0 : STATUS_ICP_NO_RESPONSE;
        case CMD_OCD_SET_PC:
            if (request->size != 2 || probe_get16(p) >= FLASH_SIZE) return STATUS_INVALID;
            return ocd_execute(0x02, p[1], p[0]) ? 0 : STATUS_ICP_NO_RESPONSE;
        default: break;
    }
    // CODE read: MOVC A,@A+DPTR with ACC, DPL and DPH saved and restored.
    unsigned address = probe_get16(p), count = probe_get16(p + 2);
    if (request->size != 4 || !count || count > OCD_RAM_MAX || address + count > FLASH_SIZE) return STATUS_INVALID;
    uint8_t acc, dpl, dph;
    if (!ocd_get_acc(&acc) || !ocd_get_direct(0x82, &dpl) || !ocd_get_direct(0x83, &dph)) return STATUS_ICP_NO_RESPONSE;
    bool ok = true;
    for (unsigned i = 0; ok && i < count; ++i) {
        unsigned location = address + i;
        ok = ocd_execute(0x90, (uint8_t)(location >> 8), (uint8_t)location) && ocd_execute(0xe4, 0, 0) &&
             ocd_execute(0x93, 0, 0) && ocd_get_acc(&reply[i]);
    }
    ok = ocd_execute(0x90, dph, dpl) && ok;
    if (!ocd_execute(0x74, acc, 0) || !ok) return STATUS_ICP_NO_RESPONSE;
    *size = count;
    return 0;
}

static uint16_t ocd_data_command(const probe_packet *request, uint8_t *reply, uint32_t *size) {
    if (request->command >= CMD_OCD_READ_CODE) {
        uint8_t current[4];
        uint32_t current_size;
        uint16_t status = ocd_state(current, &current_size);
        if (status || !current[0]) return status ? status : STATUS_DENIED;
        return ocd_extra_command(request, reply, size, probe_get16(current + 1));
    }
    unsigned min_size = request->command == CMD_OCD_READ_REGS ? 0 :
                        request->command == CMD_OCD_WRITE_REG ? 2 : 4;
    if (request->size < min_size || (request->command != CMD_OCD_WRITE_RAM && request->size != min_size))
        return STATUS_INVALID;
    uint8_t current[4];
    uint32_t current_size;
    uint16_t status = ocd_state(current, &current_size);
    if (status || !current[0]) return status ? status : STATUS_DENIED;
    if (request->command == CMD_OCD_READ_REGS) return ocd_registers(reply, size, probe_get16(current + 1));
    if (request->command == CMD_OCD_WRITE_REG) {
        unsigned reg = request->payload[0];
        uint8_t value = request->payload[1];
        if (reg >= 14) return STATUS_INVALID;
        bool ok = reg < sizeof ocd_register_sfrs ? ocd_execute(0x75, ocd_register_sfrs[reg], value)
                                               : ocd_execute((uint8_t)(0x78 + reg - 6), value, 0);
        return ok ? 0 : STATUS_ICP_NO_RESPONSE;
    }
    return ocd_ram(request, reply, size);
}

static uint16_t begin_ocd(probe_resources *resources, uint8_t config, uint8_t *reply, uint32_t *size) {
    if (!icp.unlocked || (config & 0x10)) return STATUS_DENIED;
    if (!claim_ocd_wire(resources)) return STATUS_CONFLICT;
    // Selector 0x76 is a host-driven setup write (1, 0x00, 11), matching Nu-Link bit-for-bit.
    ocd_prefix(0x76, true);
    ocd_send(1, 1);
    ocd_send(0, 8);
    ocd_send(3, 2);
    ocd_finish();
    reset_level(true);
    if (!wait_reset_high()) return STATUS_ICP_NO_RESPONSE;
    busy_wait_us_32(7000);
    reset_level(false);
    busy_wait_us_32(4500);
    send_bits(0xb23cfc, 24, ENTRY_US);
    busy_wait_us_32(1);
    send_bits(0x4dc303, 24, ENTRY_US);
    busy_wait_us_32(460);
    icp.ocd = true;
    if (ocd_run(0, false, true) != 0) return STATUS_ICP_NO_RESPONSE;
    busy_wait_us_32(900);
    if (!ocd_control(0x033)) return STATUS_ICP_NO_RESPONSE;
    busy_wait_us_32(10);
    reset_level(true);
    if (!wait_reset_high()) return STATUS_ICP_NO_RESPONSE;
    busy_wait_us_32(1000);
    return ocd_wait_for(true, reply, size);
}

uint16_t probe_nuvoton_icp_command(probe_session *session, uint8_t data, uint8_t clock, uint8_t reset, const probe_packet *request,
                                   uint8_t *reply, uint32_t *size) {
    if (request->command == CMD_ICP_BEGIN || request->command == CMD_OCD_BEGIN) {
        uint16_t status = begin(&session->resources, data, clock, reset, reply);
        if (!status && request->command == CMD_OCD_BEGIN) return begin_ocd(&session->resources, reply[2], reply, size);
        if (!status) *size = 2 + CONFIG_BYTES + 1;
        return status;
    }
    if (!icp.active || !icp.entered) return STATUS_DENIED;
    if (request->command >= CMD_OCD_STATE && request->command <= CMD_OCD_SET_PC) {
        if (!icp.ocd) return STATUS_DENIED;
        if (request->command >= CMD_OCD_READ_REGS) return ocd_data_command(request, reply, size);
        if (request->size) return STATUS_INVALID;
        switch (request->command) {
            case CMD_OCD_STATE:
                return ocd_state(reply, size);
            case CMD_OCD_HALT:
                if (!ocd_control(0x033)) return STATUS_ICP_NO_RESPONSE;
                return ocd_wait_for(true, reply, size);
            case CMD_OCD_STEP: {
                uint16_t status = ocd_state(reply, size);
                if (status || !reply[0]) {
                    *size = 0;
                    return status ? status : STATUS_DENIED;
                }
                if (!ocd_control(0x0b3)) return STATUS_ICP_NO_RESPONSE;
                busy_wait_us_32(10);
                return ocd_wait_for(true, reply, size);
            }
            case CMD_OCD_RESUME:
                if (!ocd_control(0x053)) return STATUS_ICP_NO_RESPONSE;
                // A hardware breakpoint can halt the target before the first state poll.
                busy_wait_us_32(250);
                for (unsigned attempt = 0; attempt < 40; ++attempt) {
                    uint16_t status = ocd_state(reply, size);
                    if (!status) return 0;
                    busy_wait_us_32(250);
                }
                *size = 0;
                return STATUS_ICP_NO_RESPONSE;
        }
    }
    if (icp.ocd) return STATUS_DENIED;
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
