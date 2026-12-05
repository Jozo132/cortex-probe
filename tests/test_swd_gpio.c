#include "swd/rp2350_gpio.h"
#include "swd/master.h"
#include "pico/stdlib.h"

#include <assert.h>
#include <string.h>

typedef struct { char op; unsigned pin, value; } event;
static event events[2048];
static unsigned count;
static bool gpio_output[30];
static unsigned gpio_override[30];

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

static void expect(unsigned index, char op, unsigned pin, unsigned value) {
    assert(index < count && events[index].op == op && events[index].pin == pin && events[index].value == value);
}

int main(void) {
    probe_swd_rp2350_gpio gpio;
    probe_swd_bitbang_io io;
    probe_swd_bitbang bitbang;
    probe_swd_backend backend;
    assert(!probe_swd_rp2350_gpio_init(&gpio, 0, &io) && count == 0);
    assert(!probe_swd_rp2350_gpio_init(&gpio, 1001, &io) && count == 0);
    assert(probe_swd_rp2350_gpio_init(&gpio, 5, &io));
    assert(count == 0);
    probe_swd_rp2350_gpio_prepare(&gpio);
    assert(count == 13);
    expect(0, 'v', 17, 0);
    expect(1, 'o', 16, GPIO_OVERRIDE_LOW); expect(2, 'o', 17, GPIO_OVERRIDE_LOW);
    expect(3, 'p', 16, 0); expect(4, 'p', 17, 0);
    expect(5, 'i', 16, 0); expect(6, 'i', 17, 0);
    expect(7, 'o', 16, GPIO_OVERRIDE_LOW); expect(8, 'o', 17, GPIO_OVERRIDE_LOW);
    expect(9, 'v', 16, 0); expect(10, 'v', 17, 0);
    expect(11, 'd', 16, GPIO_OUT); expect(12, 'd', 17, GPIO_OUT);
    assert(gpio_override[16] == GPIO_OVERRIDE_LOW && gpio_override[17] == GPIO_OVERRIDE_LOW);
    assert(probe_swd_bitbang_init(&bitbang, &io, &backend));
    count = 0;
    assert(backend.write_bit(backend.context, true));
    assert(count == 11);
    expect(0, 'v', 17, 0); expect(1, 'd', 17, GPIO_OUT); expect(2, 'o', 17, GPIO_OVERRIDE_NORMAL);
    expect(3, 'v', 16, 1); expect(4, 'd', 16, GPIO_OUT); expect(5, 'o', 16, GPIO_OVERRIDE_NORMAL);
    expect(6, 'w', 0, 5); expect(7, 'v', 17, 1); expect(8, 'd', 17, GPIO_OUT);
    expect(9, 'o', 17, GPIO_OVERRIDE_NORMAL); expect(10, 'w', 0, 5);
    count = 0;
    assert(backend.turnaround(backend.context, true));
    expect(0, 'v', 17, 0); expect(1, 'd', 17, GPIO_OUT); expect(2, 'o', 17, GPIO_OVERRIDE_NORMAL);
    expect(3, 'o', 16, GPIO_OVERRIDE_LOW);
    bool value = false;
    assert(backend.read_bit(backend.context, &value) && value);
    backend.release(backend.context);
    assert(count >= 9);
    expect(count - 9, 'v', 17, 0);
    expect(count - 8, 'o', 16, GPIO_OVERRIDE_LOW); expect(count - 7, 'o', 17, GPIO_OVERRIDE_LOW);
    expect(count - 6, 'p', 16, 0); expect(count - 5, 'p', 17, 0);
    expect(count - 4, 'i', 16, 0); expect(count - 3, 'i', 17, 0);
    expect(count - 2, 'o', 16, GPIO_OVERRIDE_LOW); expect(count - 1, 'o', 17, GPIO_OVERRIDE_LOW);
    assert(!gpio_output[16] && !gpio_output[17]);
    count = 0;
    assert(backend.write_bit(backend.context, false));
    assert(gpio_output[16] && gpio_output[17] && gpio_override[16] == GPIO_OVERRIDE_NORMAL && gpio_override[17] == GPIO_OVERRIDE_NORMAL);
    backend.release(backend.context);
    count = 0;
    probe_session session = {0};
    probe_packet request = {PROBE_VERSION, 0, CMD_SWD_BEGIN, 1, 0, NULL};
    uint8_t response[5];
    uint32_t size = 0;
    assert(probe_swd_master_command(&session, &request, response, &size, 0) == STATUS_CONFLICT);
    assert(count == 0);
    assert(probe_authorize_swd(&session, 250, 0));
    assert(!probe_swd_master_command(&session, &request, response, &size, 0));
    assert(count == 13 && session.resources.driver[16] && session.resources.driver[17]);
    uint8_t dap[PROBE_DAP_SIZE] = {2, 1};
    count = 0;
    assert(probe_swd_dap_command(&session, dap, 2, "TEST", 0) == 2 && !dap[1] && count == 0);
    count = 0;
    const uint8_t transfer[] = {0, 1, 0, 0, 0, 0, 0};
    request.command = CMD_SWD_TRANSFER;
    request.payload = transfer;
    request.size = sizeof(transfer);
    assert(!probe_swd_master_command(&session, &request, response, &size, 0));
    assert(size == 5 && response[0] == 3);
    count = 0;
    const uint8_t batch[] = {2, 0, 1, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0};
    uint8_t batch_reply[11];
    request.command = CMD_SWD_BATCH;
    request.payload = batch;
    request.size = sizeof(batch);
    assert(!probe_swd_master_command(&session, &request, batch_reply, &size, 0));
    assert(size == 6 && batch_reply[0] == 1 && batch_reply[1] == 3);
    uint8_t stats[32];
    request.command = CMD_SWD_STATS;
    assert(!probe_swd_master_command(&session, &request, stats, &size, 0));
    assert(size == sizeof(stats) && probe_get32(stats + 12) == 2 && probe_get32(stats) == 0);
    probe_swd_master_reset();
    assert(!session.resources.driver[16] && !session.resources.driver[17]);
    assert(gpio_override[16] == GPIO_OVERRIDE_LOW && gpio_override[17] == GPIO_OVERRIDE_LOW);
    request.command = CMD_SWD_SELECT;
    assert(probe_swd_master_command(&session, &request, response, &size, 0) == STATUS_DENIED);
    probe_release(&session);
    count = 0;
    dap[0] = 2; dap[1] = 1;
    assert(probe_swd_dap_command(&session, dap, 2, "TEST", 0) == 2 && dap[1] == 1);
    assert(session.dap_owned && session.resources.driver[16] && session.resources.driver[17]);
    request.command = CMD_SWD_BEGIN;
    assert(probe_swd_master_command(&session, &request, response, &size, 0) == STATUS_CONFLICT);
    dap[0] = 3;
    assert(probe_swd_dap_command(&session, dap, 1, "TEST", 0) == 2 && !dap[1]);
    assert(!session.dap_owned && !session.resources.driver[16] && !session.resources.driver[17]);
    assert(gpio_override[16] == GPIO_OVERRIDE_LOW && gpio_override[17] == GPIO_OVERRIDE_LOW);

    dap[0] = 2; dap[1] = 2;
    count = 0;
    assert(probe_swd_dap_command(&session, dap, 2, "TEST", 0) == 2 && dap[1] == 2);
    assert(session.dap_owned && gpio_output[16] && gpio_output[17] && gpio_output[18]);
    assert(!gpio_output[19] && session.resources.observers[19] && !session.resources.driver[19]);
    const unsigned prior = count;
    assert(probe_swd_master_command(&session, &request, response, &size, 0) == STATUS_CONFLICT);
    assert(count == prior);
    dap[0] = 0x14; dap[1] = 1; dap[2] = 0xc1; dap[3] = 1;
    count = 0;
    assert(probe_swd_dap_command(&session, dap, 4, "TEST", 0) == 3 && !dap[1] && dap[2] == 1);
    expect(0, 'v', 16, 1); expect(1, 'v', 18, 1);
    expect(3, 'v', 17, 1); expect(4, 'r', 19, 0); expect(6, 'v', 17, 0);
    count = 0;
    dap[0] = 0x14; dap[1] = 1; dap[2] = 0x80;
    assert(probe_swd_dap_command(&session, dap, 3, "TEST", 0) == 2 && dap[1] == 0xff && count == 0);
    dap[0] = 3;
    assert(probe_swd_dap_command(&session, dap, 1, "TEST", 0) == 2 && !dap[1]);
    assert(!session.dap_owned && !session.resources.observers[19]);
    for (unsigned pin = 16; pin <= 19; ++pin) assert(!gpio_output[pin] && gpio_override[pin] == GPIO_OVERRIDE_LOW);

    assert(probe_authorize_swd(&session, 250, 0));
    request.command = CMD_JTAG_BEGIN;
    request.size = 0;
    request.payload = NULL;
    count = 0;
    assert(!probe_swd_master_command(&session, &request, response, &size, 0));
    assert(!probe_swd_master_locked_inputs(&session, 1, 0));
    dap[0] = 2; dap[1] = 1;
    assert(probe_swd_dap_command(&session, dap, 2, "TEST", 0) == 2 && !dap[1]);
    probe_swd_master_reset();
    assert(!session.resources.observers[19] && !session.resources.driver[18]);
    for (unsigned pin = 16; pin <= 19; ++pin) assert(!gpio_output[pin] && gpio_override[pin] == GPIO_OVERRIDE_LOW);
    return 0;
}