#include "swd/master.h"
#include "swd/rp2350_pio.h"
#include "pico/stdlib.h"

#include <assert.h>
#include <string.h>

typedef struct { char op; unsigned pin, value; } event;
static event events[2048];
static unsigned count;
static bool gpio_output[30];
static unsigned gpio_override[30];
static unsigned pio_starts, pio_releases, pio_ends;
static bool pio_active;
static uint32_t pio_clock, jtag_clock;

static void record(char op, unsigned pin, unsigned value) {
    assert(count < sizeof(events) / sizeof(events[0]));
    events[count++] = (event){op, pin, value};
}
void gpio_set_oeover(unsigned pin, unsigned value) { record('o', pin, value); gpio_override[pin] = value; }
void gpio_disable_pulls(unsigned pin) { record('p', pin, 0); }
void gpio_init(unsigned pin) { record('i', pin, 0); gpio_output[pin] = false; gpio_override[pin] = GPIO_OVERRIDE_NORMAL; }
void gpio_put(unsigned pin, bool value) { record('v', pin, value); }
void gpio_set_dir(unsigned pin, bool output) { record('d', pin, output); gpio_output[pin] = output; }
bool gpio_get(unsigned pin) { record('r', pin, 0); return true; }
void busy_wait_us_32(uint32_t delay) { record('w', 0, delay); }
static bool mock_write_bits(void *context, uint32_t bits, unsigned length) { (void)context; (void)bits; (void)length; return true; }
static bool mock_write_bit(void *context, bool bit) { return mock_write_bits(context, bit, 1); }
static bool mock_read_bit(void *context, bool *bit) { (void)context; *bit = true; return true; }
static bool mock_read_bits(void *context, uint32_t *bits, unsigned length) {
    (void)context;
    *bits = length == 32 ? UINT32_MAX : (1u << length) - 1u;
    return true;
}
static bool mock_turn(void *context, bool target_drives) { (void)context; (void)target_drives; return true; }
static void mock_pio_release(void *context) {
    (void)context; ++pio_releases;
    gpio_set_oeover(16, GPIO_OVERRIDE_LOW); gpio_set_oeover(17, GPIO_OVERRIDE_LOW);
}
bool probe_swd_pio_begin(probe_session *session, uint8_t dio, uint8_t clock, uint32_t hz, probe_swd_backend *backend) {
    assert(session && dio == 16 && clock == 17);
    ++pio_starts;
    if (hz != 250000) return false;
    pio_clock = hz;
    pio_active = true;
    *backend = (probe_swd_backend){.write_bit = mock_write_bit, .read_bit = mock_read_bit,
        .write_bits = mock_write_bits, .read_bits = mock_read_bits,
        .turnaround = mock_turn, .release = mock_pio_release};
    return true;
}
void probe_swd_pio_end(void) { if (pio_active) { pio_active = false; ++pio_ends; } }
bool probe_swd_pio_set_clock(uint32_t hz) {
    if (!pio_active || hz < 1000 || hz > 5000000) return false;
    pio_clock = hz;
    return true;
}
uint8_t probe_swd_pio_pin_levels(uint8_t dio, uint8_t clock) {
    return (uint8_t)((gpio_get(clock) ? 1u : 0u) | (gpio_get(dio) ? 2u : 0u) | (gpio_get(22) ? 0x80u : 0u));
}
static bool jtag_pio_active;
bool probe_jtag_pio_begin(probe_session *session, uint32_t hz, const uint8_t pins[4]) {
    assert(pins[0] == 16 && pins[1] == 17 && pins[2] == 18 && pins[3] == 19);
    assert(session && hz >= 1000 && hz <= 5000000);
    jtag_pio_active = true;
    jtag_clock = hz;
    for (unsigned pin = 16; pin <= 18; ++pin) gpio_set_dir(pin, GPIO_OUT);
    return true;
}
bool probe_jtag_pio_set_clock(uint32_t hz) {
    if (!jtag_pio_active || hz < 1000 || hz > 5000000) return false;
    jtag_clock = hz;
    return true;
}
bool probe_jtag_pio_cycle(void *context, bool tms, bool tdi, bool *tdo) {
    (void)context;
    gpio_put(16, tms); gpio_put(18, tdi); busy_wait_us_32(2); gpio_put(17, true);
    if (tdo) *tdo = gpio_get(19);
    busy_wait_us_32(2); gpio_put(17, false);
    return true;
}
bool probe_jtag_pio_bits(void *context, bool tms, uint32_t tdi, unsigned bits, uint32_t *tdo) {
    uint32_t result = 0;
    for (unsigned index = 0; index < bits; ++index) {
        bool value = false;
        if (!probe_jtag_pio_cycle(context, tms, ((tdi >> index) & 1u) != 0, tdo ? &value : NULL)) return false;
        result |= (uint32_t)value << index;
    }
    if (tdo) *tdo = result;
    return true;
}
void probe_jtag_pio_release(void *context) {
    (void)context;
    if (jtag_pio_active) for (unsigned pin = 16; pin <= 19; ++pin) {
        gpio_set_dir(pin, GPIO_IN); gpio_set_oeover(pin, GPIO_OVERRIDE_LOW);
    }
}
void probe_jtag_pio_end(void) { if (jtag_pio_active) { probe_jtag_pio_release(NULL); jtag_pio_active = false; } }

static void expect(unsigned index, char op, unsigned pin, unsigned value) {
    assert(index < count && events[index].op == op && events[index].pin == pin && events[index].value == value);
}

int main(void) {
    uint8_t pads[PINOUT_CHANNELS * 2] = {0};
    probe_put16(pads, 1);
    assert(!probe_swd_master_routes(16, 17, 1, pads));
    uint8_t policy[52] = {1, 3, 1, 0};
    for (unsigned index = 0; index < 3; ++index) {
        uint8_t *entry = policy + 4 + 16 * index;
        probe_put32(entry, 0x1000 + 4 * index);
        probe_put32(entry + 4, 1);
        probe_put32(entry + 8, 1);
        probe_put16(entry + 12, index ? 1 : 0);
        entry[14] = (uint8_t)index;
    }
    assert(probe_swd_master_receiver_policy(policy, sizeof policy, pads));
    assert(probe_swd_master_routes(16, 17, 1, pads));
    assert(!probe_swd_master_routes(16, 17, 2, pads));
    probe_put16(pads, 2);
    assert(!probe_swd_master_routes(16, 17, 1, pads));
    assert(probe_swd_master_receiver_policy(NULL, 0, NULL));
    probe_session session = {0};
    probe_packet request = {PROBE_VERSION, 0, CMD_SWD_BEGIN, 1, 0, NULL};
    uint8_t response[5];
    uint32_t size = 0;
    assert(probe_swd_master_command(&session, &request, response, &size, 0) == STATUS_CONFLICT);
    assert(count == 0);
    assert(probe_authorize_swd(&session, 250, 0));
    assert(!probe_swd_master_command(&session, &request, response, &size, 0));
    assert(count == 0 && session.resources.driver[16] && session.resources.driver[17]);
    uint8_t dap[PROBE_DAP_SIZE] = {2, 1};
    count = 0;
    assert(probe_swd_dap_command(&session, dap, 2, "TEST", 0, true, true) == 2 && !dap[1] && count == 0);
    count = 0;
    const uint8_t transfer[] = {0, 1, 0, 0, 0, 0, 0};
    request.command = CMD_SWD_TRANSFER;
    request.payload = transfer;
    request.size = sizeof(transfer);
    assert(!probe_swd_master_command(&session, &request, response, &size, 0));
    assert(size == 5 && response[0] == PROBE_SWD_NO_RESPONSE);
    count = 0;
    const uint8_t batch[] = {2, 0, 1, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0};
    uint8_t batch_reply[11];
    request.command = CMD_SWD_BATCH;
    request.payload = batch;
    request.size = sizeof(batch);
    assert(!probe_swd_master_command(&session, &request, batch_reply, &size, 0));
    assert(size == 6 && batch_reply[0] == 1 && batch_reply[1] == PROBE_SWD_NO_RESPONSE);
    uint8_t stats[32];
    request.command = CMD_SWD_STATS;
    assert(!probe_swd_master_command(&session, &request, stats, &size, 0));
    assert(size == sizeof(stats) && probe_get32(stats + 12) == 2 && probe_get32(stats) == 0);
    probe_swd_master_reset();
    assert(!session.resources.driver[16] && !session.resources.driver[17]);
    assert(gpio_override[16] == GPIO_OVERRIDE_LOW && gpio_override[17] == GPIO_OVERRIDE_LOW);
    const uint8_t pio_options[] = {250, 0, 0, 0, 0, 0, 0, 0, 0x90, 0xd0, 3, 0};
    request.command = CMD_SWD_BEGIN;
    request.payload = pio_options;
    request.size = sizeof(pio_options);
    assert(!probe_swd_master_command(&session, &request, response, &size, 0));
    assert(pio_starts == 2 && pio_active && session.resources.driver[16] && session.resources.driver[17]);
    const uint8_t clock_options[] = {0, 0x35, 0x0c, 0};
    request.command = CMD_SWD_CLOCK; request.payload = clock_options; request.size = sizeof(clock_options);
    assert(!probe_swd_master_command(&session, &request, response, &size, 0) && pio_clock == 800000);
    unsigned prior_releases = pio_releases, prior_ends = pio_ends;
    probe_swd_master_reset();
    assert(!pio_active && pio_releases == prior_releases + 1 && pio_ends == prior_ends + 1);
    assert(!session.resources.driver[16] && !session.resources.driver[17]);
    probe_release(&session);
    assert(probe_authorize_swd(&session, 250, 0));
    uint8_t bad_pio_options[sizeof(pio_options)];
    memcpy(bad_pio_options, pio_options, sizeof(pio_options));
    bad_pio_options[8] = 0;
    request.command = CMD_SWD_BEGIN;
    request.size = sizeof(bad_pio_options);
    request.payload = bad_pio_options;
    assert(probe_swd_master_command(&session, &request, response, &size, 0) == STATUS_CONFLICT);
    assert(pio_starts == 3 && !pio_active && !session.resources.driver[16] && !session.resources.driver[17]);
    probe_release(&session);
    request.command = CMD_SWD_SELECT;
    assert(probe_swd_master_command(&session, &request, response, &size, 0) == STATUS_DENIED);
    probe_release(&session);
    count = 0;
    dap[0] = 2; dap[1] = 1;
    assert(probe_swd_dap_command(&session, dap, 2, "TEST", 0, true, true) == 2 && dap[1] == 1);
    assert(session.dap_owned && session.resources.driver[16] && session.resources.driver[17]);
    request.command = CMD_SWD_BEGIN;
    assert(probe_swd_master_command(&session, &request, response, &size, 0) == STATUS_CONFLICT);
    dap[0] = 3;
    assert(probe_swd_dap_command(&session, dap, 1, "TEST", 0, true, true) == 2 && !dap[1]);
    assert(!session.dap_owned && !session.resources.driver[16] && !session.resources.driver[17]);
    assert(gpio_override[16] == GPIO_OVERRIDE_LOW && gpio_override[17] == GPIO_OVERRIDE_LOW);

    dap[0] = 2; dap[1] = 2;
    count = 0;
    assert(probe_swd_dap_command(&session, dap, 2, "TEST", 0, true, true) == 2 && dap[1] == 2);
    dap[0] = 0x11; dap[1] = 0x40; dap[2] = 0x42; dap[3] = 0x0f; dap[4] = 0;
    assert(probe_swd_dap_command(&session, dap, 5, "TEST", 0, true, true) == 2 && !dap[1] && jtag_clock == 1000000);
    assert(session.dap_owned && gpio_output[16] && gpio_output[17] && gpio_output[18]);
    assert(!gpio_output[19] && session.resources.observers[19] && !session.resources.driver[19]);
    const unsigned prior = count;
    assert(probe_swd_master_command(&session, &request, response, &size, 0) == STATUS_CONFLICT);
    assert(count == prior);
    dap[0] = 0x14; dap[1] = 1; dap[2] = 0xc1; dap[3] = 1;
    count = 0;
    assert(probe_swd_dap_command(&session, dap, 4, "TEST", 0, true, true) == 3 && !dap[1] && dap[2] == 1);
    expect(0, 'v', 16, 1); expect(1, 'v', 18, 1);
    expect(3, 'v', 17, 1); expect(4, 'r', 19, 0); expect(6, 'v', 17, 0);
    count = 0;
    dap[0] = 0x14; dap[1] = 1; dap[2] = 0x80;
    assert(probe_swd_dap_command(&session, dap, 3, "TEST", 0, true, true) == 2 && dap[1] == 0xff && count == 0);
    dap[0] = 3;
    assert(probe_swd_dap_command(&session, dap, 1, "TEST", 0, true, true) == 2 && !dap[1]);
    assert(!session.dap_owned && !session.resources.observers[19]);
    for (unsigned pin = 16; pin <= 19; ++pin) assert(!gpio_output[pin] && gpio_override[pin] == GPIO_OVERRIDE_LOW);

    assert(probe_authorize_swd(&session, 250, 0));
    request.command = CMD_JTAG_BEGIN;
    request.size = sizeof(pio_options);
    request.payload = pio_options;
    count = 0;
    assert(!probe_swd_master_command(&session, &request, response, &size, 0));
    assert(jtag_clock == 250000);
    assert(!probe_swd_master_locked_inputs(&session, 1, 0));
    dap[0] = 2; dap[1] = 1;
    assert(probe_swd_dap_command(&session, dap, 2, "TEST", 0, true, true) == 2 && !dap[1]);
    probe_swd_master_reset();
    assert(!session.resources.observers[19] && !session.resources.driver[18]);
    for (unsigned pin = 16; pin <= 19; ++pin) assert(!gpio_output[pin] && gpio_override[pin] == GPIO_OVERRIDE_LOW);
    return 0;
}
