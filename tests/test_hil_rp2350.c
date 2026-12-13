#include "hil/rp2350.h"
#include "board/onboard.h"
#include "macro/module.h"
#include "macro/runtime.h"
#include "analyzer/capture.h"
#include "scheduler/edge_capture.h"
#include "hardware/timer.h"
#include "pico/stdlib.h"

#include <assert.h>
#include <string.h>

static uint64_t now, target;
static uint32_t enabled, values;
static bool policy_ok = true, alarm_claimed, watchdog, fail_prepare, fail_release;
static void (*alarm_callback)(uint);

uint16_t probe_capture_command(probe_resources *resources, const probe_packet *request, uint8_t *reply,
                               size_t capacity, uint32_t *size) {
    (void)resources; (void)request; (void)reply; (void)capacity; (void)size;
    return STATUS_UNSUPPORTED;
}
void probe_capture_cancel_finite(probe_resources *resources) { (void)resources; }
uint16_t probe_edge_capture_start(probe_session *session, const uint8_t *pins, uint8_t count, uint64_t deadline) {
    (void)session; (void)pins; (void)count; (void)deadline;
    return STATUS_UNSUPPORTED;
}
uint8_t probe_edge_capture_next(uint32_t *endpoint, uint32_t *level, uint32_t *timestamp) {
    (void)endpoint; (void)level; (void)timestamp;
    return EDGE_CAPTURE_EMPTY;
}
void probe_edge_capture_stop(void) {}
uint16_t probe_edge_stream_start(probe_session *session, const uint8_t *pins, uint8_t count) {
    return probe_edge_capture_start(session,pins,count,session->deadline_us);
}
uint8_t probe_edge_stream_next(uint32_t *port, uint32_t *level, uint64_t *time) {
    uint32_t stamp = 0;
    uint8_t state = probe_edge_capture_next(port,level,&stamp);
    *time = stamp;
    return state;
}
uint32_t probe_macro_test_call(const uint8_t *entry, macro_context *context, const macro_event *event) {
    (void)entry; (void)context; (void)event;
    return MACRO_FAIL;
}
uint32_t probe_macro_v3_test_call(const uint8_t *entry, macro_v3_context *context, const macro_event *event) {
    (void)entry;
    if (event->kind == MACRO_BEGIN) return MACRO_CONTINUE;
    assert(event->kind == MACRO_HIL_UPDATE);
    bool first, second;
    uint32_t parameter;
    assert(context->services->level(context, 1, &first));
    assert(context->services->level(context, 2, &second));
    assert(context->services->parameter(context, 0, &parameter) && parameter == 3);
    assert(context->services->output(context, 3, first));
    assert(context->services->output(context, 4, second));
    assert(context->services->result(context, 0, event->sample_index + 1));
    return MACRO_CONTINUE;
}

uint64_t time_us_64(void) { return now; }
int hardware_alarm_claim_unused(bool required) { (void)required; if (alarm_claimed) return -1; alarm_claimed = true; return 0; }
void hardware_alarm_unclaim(uint alarm) { assert(!alarm); alarm_claimed = false; }
void hardware_alarm_set_callback(uint alarm, void (*callback)(uint)) { assert(!alarm); alarm_callback = callback; }
bool hardware_alarm_set_target(uint alarm, absolute_time_t deadline) { assert(!alarm); target = deadline; return now >= deadline; }
void hardware_alarm_cancel(uint alarm) { assert(!alarm); target = 0; }
void gpio_set_oeover(unsigned pin, unsigned value) { if (value == GPIO_OVERRIDE_LOW) enabled &= ~(UINT32_C(1) << pin); }
bool board_data_inputs_valid(uint32_t mask) { return mask == 1 || mask == 0x21; }
bool board_data_drive(uint32_t mask, uint32_t output) { values = output; enabled |= mask; return true; }
bool probe_swd_master_routed_inputs(probe_session *session, uint32_t mask, uint64_t timestamp) {
    (void)session; (void)timestamp;
    return policy_ok && (mask == 2 || mask == 0x104);
}
bool probe_watchdog_begin_drive(void) { if (watchdog) return false; watchdog = true; return true; }
bool probe_watchdog_progress_drive(void) { return watchdog; }
void probe_watchdog_end_drive(bool passive) { assert(passive); watchdog = false; }
static bool prepare(void *context, uint32_t mask) { (void)context; enabled &= ~mask; return !fail_prepare; }
static bool release(void *context, uint32_t mask) {
    (void)context;
    if (fail_release) return false;
    enabled &= ~mask;
    return true;
}
static uint32_t read_inputs(void *context) { (void)context; return 0x21; }

static uint16_t macro_command(probe_session *session, const probe_gpio_io *io, uint16_t command,
                              const uint8_t *data, uint32_t length, uint8_t *reply, uint32_t *size) {
    const probe_packet request = {.command = command, .payload = data, .size = length};
    return probe_macro_command(session, io, &request, reply, size, now);
}

static void check_macro_integration(probe_session *session, const probe_gpio_io *io) {
    uint8_t reply[PROBE_MAX_PAYLOAD], upload[4 + 202] = {0}, start[24] = {0}, id[4];
    uint32_t size = 0;
    probe_macro_init();
    assert(!macro_command(session, io, CMD_MACRO_V3_CAPS, NULL, 0, reply, &size));
    uint8_t *package = upload + 4;
    memcpy(package, "MAC3", 4);
    probe_put16(package + 4, MACRO_V3_ABI);
    probe_put16(package + 6, MACRO_V3_HIL);
    probe_put32(package + 8, probe_get32(reply + 24));
    probe_put32(package + 12, 1);
    memcpy(package + 16, "model", 5);
    probe_put32(package + 32, 2);
    package[52] = 4;
    package[53] = 1;
    package[54] = 1;
    probe_put32(package + 56, 4);
    probe_put32(package + 60, 200);
    memcpy(package + 64, "first", 5);
    probe_put32(package + 80, MACRO_V3_CAPTURE);
    memcpy(package + 84, "second", 6);
    probe_put32(package + 100, MACRO_V3_CAPTURE);
    memcpy(package + 104, "third", 5);
    probe_put32(package + 120, MACRO_V3_TIMED);
    memcpy(package + 124, "fourth", 6);
    probe_put32(package + 140, MACRO_V3_TIMED);
    memcpy(package + 144, "gain", 4);
    probe_put32(package + 160, MACRO_V3_U32);
    probe_put32(package + 168, 5);
    memcpy(package + 172, "count", 5);
    probe_put32(package + 188, MACRO_V3_U32);
    probe_put32(package + 196, 10);
    probe_put32(package + 48, probe_crc32(package + 200, 2));
    assert(!macro_command(session, io, CMD_MACRO_UPLOAD, upload, sizeof upload, reply, &size));
    probe_put32(upload, sizeof upload - 4);
    assert(!macro_command(session, io, CMD_MACRO_COMMIT, upload, 4, reply, &size));
    probe_put32(start, 10);
    start[6] = 4;
    start[7] = 1;
    probe_put32(start + 8, probe_crc32(package, 200));
    start[13] = 5;
    start[14] = 2;
    start[15] = 8;
    probe_put32(start + 16, 3);
    probe_put32(start + 20, 100);
    assert(!macro_command(session, io, CMD_MACRO_V3_START, start, sizeof start, reply, &size) && size == 4);
    memcpy(id, reply, sizeof id);
    assert(probe_macro_active() && watchdog && alarm_claimed && !enabled);
    probe_macro_service(&session->resources, now);
    assert(enabled == 0x104 && values == 0x104 && target == 20);
    assert(!macro_command(session, io, CMD_MACRO_POLL, id, sizeof id, reply, &size));
    assert(size == 39 && reply[0] == 1 && probe_get32(reply + 5) == 1);
    assert(!macro_command(session, io, CMD_MACRO_V3_RESULTS, id, sizeof id, reply, &size));
    assert(size == 5 && reply[0] == 1 && probe_get32(reply + 1) == 1);
    fail_release = true;
    assert(macro_command(session, io, CMD_MACRO_STOP, id, sizeof id, reply, &size) == STATUS_DENIED);
    assert(!enabled && probe_macro_active() && watchdog && alarm_claimed);
    fail_release = false;
    probe_macro_service(&session->resources, now);
    assert(!probe_macro_active() && !watchdog && !alarm_claimed);
    assert(!macro_command(session, io, CMD_MACRO_POLL, id, sizeof id, reply, &size) && reply[0] == 3 && !reply[26]);

    memcpy(package, "MOD4", 4);
    probe_put16(package + 4, 4);
    uint32_t base = probe_get32(package + 8);
    package[55] = 4;
    assert(!probe_macro_validate(package, 202, base)); // inputs need capture
    package[55] = 6;
    assert(probe_macro_validate(package, 202, base));
    probe_put32(package + 120, MACRO_V3_CAPTURE);
    assert(!probe_macro_validate(package, 202, base)); // one output
    probe_put32(package + 120, MACRO_V3_TIMED);
    package[55] = 0;
    probe_put32(upload, 0);
    assert(!macro_command(session, io, CMD_MACRO_UPLOAD, upload, sizeof upload, reply, &size));
    probe_put32(upload, sizeof upload - 4);
    assert(!macro_command(session, io, CMD_MACRO_COMMIT, upload, 4, reply, &size));
    assert(!enabled && !watchdog);
    now = UINT32_MAX - 5;
    probe_renew(session, now);
    uint8_t settings[36] = {0}, patch[28] = {0};
    memcpy(settings, start, 20);
    probe_put32(settings + 8, probe_crc32(package, 200));
    probe_put32(settings + 28, 3);
    assert(!macro_command(session, io, CMD_MACRO_V3_START, settings, sizeof settings, reply, &size));
    memcpy(id, reply, 4);
    memcpy(patch, id, 4);
    probe_put32(patch + 8, 1);
    probe_put32(patch + 24, 6);
    assert(macro_command(session, io, CMD_MODULE_PATCH, patch, sizeof patch, reply, &size) == STATUS_INVALID);
    probe_put32(patch + 24, 4);
    assert(!macro_command(session, io, CMD_MODULE_PATCH, patch, sizeof patch, reply, &size));
    assert(macro_command(session, io, CMD_MODULE_PATCH, patch, sizeof patch, reply, &size) == STATUS_CONFLICT);
    now += 4; // START transport overhead before the first dispatch.
    for (unsigned i = 0; i < 3; ++i) {
        probe_macro_service(&session->resources, now);
        now += 10;
    }
    assert(!enabled && !watchdog && !alarm_claimed && !probe_macro_active());
    assert(!macro_command(session, io, CMD_MODULE_EVENTS, id, 4, reply, &size));
    assert(size == 132 && probe_get32(reply + 32) == 3 && probe_get32(reply + 96) == 4);
    assert(probe_get32(reply + 56) == 1); // timestamp high word after rollover
    assert(!macro_command(session, io, CMD_MODULE_METRICS, id, 4, reply, &size));
    assert(probe_get32(reply) == 3 && probe_get32(reply + 40) == 1 && probe_get32(reply + 56) == 1);
    assert(probe_get32(reply + 32) == 0); // initial dispatch defines the grid
}
#include "hil/module_runtime.h"
uint32_t probe_module_test_call(module_context *context, uint32_t phase) {
    if (phase == MODULE_STEP) context->services->emit(1, context->parameters[0]);
    return MODULE_OK;
}

int main(void) {
    probe_session session = {0};
    assert(probe_authorize_swd(&session, 250, 0));
    const probe_gpio_io io = {.prepare = prepare, .release = release, .read = read_inputs};
    probe_hil_rp2350 hil = {0};
    assert(probe_hil_rp2350_init(&hil, &session, &io));
    assert(probe_hil_rp2350_acquire(&hil, 1, 2));
    assert(probe_hil_rp2350_arm(&hil, 10));
    assert(watchdog && alarm_claimed && target == 10 && !enabled);
    uint16_t inputs;
    assert(probe_hil_rp2350_valid(&hil) && probe_hil_rp2350_sample(&hil, &inputs) && inputs == 1);
    assert(probe_hil_rp2350_publish(&hil, 2) && enabled == 2 && values == 2);
    now = 10;
    alarm_callback(0);
    assert(!enabled && hil.revoked);
    assert(!probe_hil_rp2350_publish(&hil, 2) && !enabled);
    assert(probe_hil_rp2350_release(&hil));
    assert(!watchdog && !alarm_claimed && !hil.lease.session);

    now = 30;
    assert(probe_hil_rp2350_init(&hil, &session, &io));
    assert(probe_hil_rp2350_acquire(&hil, 1, 2) && probe_hil_rp2350_arm(&hil, 40));
    assert(probe_hil_rp2350_publish(&hil, 2) && enabled == 2);
    policy_ok = false;
    assert(!probe_hil_rp2350_publish(&hil, 2));
    assert(probe_hil_rp2350_release(&hil) && !enabled && !watchdog && !alarm_claimed);
    policy_ok = true;

    now = 50;
    assert(probe_hil_rp2350_init(&hil, &session, &io));
    assert(probe_hil_rp2350_acquire(&hil, 1, 2) && probe_hil_rp2350_arm(&hil, 60));
    assert(probe_hil_rp2350_publish(&hil, 2) && enabled == 2);
    fail_release = true;
    assert(!probe_hil_rp2350_release(&hil) && !enabled && hil.lease.session && watchdog && alarm_claimed);
    assert(!probe_hil_rp2350_init(&hil, &session, &io));
    fail_release = false;
    assert(probe_hil_rp2350_release(&hil) && !watchdog && !alarm_claimed && !hil.lease.session);

    assert(probe_hil_rp2350_init(&hil, &session, &io));
    fail_prepare = fail_release = true;
    assert(!probe_hil_rp2350_acquire(&hil, 1, 2) && hil.lease.session);
    assert(!probe_hil_rp2350_release(&hil) && hil.lease.session);
    fail_prepare = fail_release = false;
    assert(probe_hil_rp2350_release(&hil) && !hil.lease.session);

    const probe_claim occupied = {RES_GPIO, 1, true};
    assert(probe_claim_resources(&session.resources, 1, &occupied, 1));
    assert(probe_hil_rp2350_init(&hil, &session, &io));
    enabled = 2;
    assert(!probe_hil_rp2350_acquire(&hil, 1, 2) && !hil.lease.session);
    assert(probe_hil_rp2350_release(&hil) && enabled == 2);
    probe_release_resources(&session.resources, 1);
    enabled = 0;
    now = 0;
    check_macro_integration(&session, &io);
    return 0;
}