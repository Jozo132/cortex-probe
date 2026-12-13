#include "macro/module.h"
#include "macro/runtime.h"
#include "macro/store.h"
#include "bench/store.h"
#include "scheduler/edge_capture.h"
#include "analyzer/capture.h"
#include "hil/rp2350.h"
#include <assert.h>
#include <string.h>

static uint32_t calls, starts, releases, reply_size;
static uint16_t captured_mask;
static uint8_t reply[72], run_id[8];
static bool complete, acquired;
static bool hil_release_fails;
static bool hil_acquire_fails, hil_arm_fails, hil_valid_fails, hil_sample_fails, hil_publish_fails, hil_module_fails;
static uint64_t hil_now;
static uint32_t hil_callback_delay;
static uint16_t hil_driven;
static probe_state state = {.session = {.mode = PROBE_OBSERVE}};
#define resources (state.session.resources)

enum { SLOT_BYTES = 8192 };
static uint8_t flash[2 * SLOT_BYTES];
static bool store_enabled;
static unsigned flash_operations;
static uint8_t bench_flash[4 * 8192];
static bool bench_enabled;

static bool flash_read(void *context, uint32_t offset, void *data, size_t bytes) {
    (void)context;
    ++flash_operations;
    memcpy(data, flash + offset, bytes);
    return true;
}

static bool flash_erase(void *context, uint32_t offset, size_t bytes) {
    (void)context;
    ++flash_operations;
    memset(flash + offset, 0xff, bytes);
    return true;
}

static bool flash_program(void *context, uint32_t offset, const void *data, size_t bytes) {
    (void)context;
    ++flash_operations;
    memcpy(flash + offset, data, bytes);
    return true;
}

const macro_store *probe_macro_board_store(void) {
    static const macro_store store = {NULL, flash_read, flash_erase, flash_program, {0, SLOT_BYTES}, SLOT_BYTES};
    return store_enabled ? &store : NULL;
}

static bool bench_read(void *context, uint32_t offset, void *data, size_t bytes) {
    (void)context;
    assert(offset <= sizeof bench_flash && bytes <= sizeof bench_flash - offset);
    memcpy(data, bench_flash + offset, bytes);
    return true;
}

static bool bench_erase(void *context, uint32_t offset, size_t bytes) {
    (void)context;
    assert(offset % 16384 == 0 && bytes == 16384 && offset <= sizeof bench_flash - bytes);
    memset(bench_flash + offset, 0xff, bytes);
    return true;
}

static bool bench_program(void *context, uint32_t offset, const void *data, size_t bytes) {
    (void)context;
    assert(offset % BENCH_STORE_PAGE == 0 && bytes == BENCH_STORE_PAGE && offset <= sizeof bench_flash - bytes);
    const uint8_t *input = data;
    for (size_t index = 0; index < bytes; ++index) {
        assert((bench_flash[offset + index] & input[index]) == input[index]);
        bench_flash[offset + index] &= input[index];
    }
    return true;
}

const bench_store *probe_bench_board_store(void) {
    static const bench_store store = {NULL, bench_read, bench_erase, bench_program,
                                      {0, 16384}, 16384, 8192, 4096, true};
    return bench_enabled ? &store : NULL;
}
bench_result probe_bench_board_provision(const uint8_t evidence[32]) { (void)evidence; return BENCH_DENIED; }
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

uint64_t probe_hil_rp2350_now(void) { return hil_now; }
bool probe_hil_rp2350_init(probe_hil_rp2350 *hil, probe_session *session, const probe_gpio_io *io) {
    (void)hil; (void)session; (void)io;
    return true;
}
bool probe_hil_rp2350_acquire(probe_hil_rp2350 *hil, uint16_t inputs, uint16_t outputs) {
    (void)hil;
    return !hil_acquire_fails && inputs == 2 && outputs == 4;
}
bool probe_hil_rp2350_arm(probe_hil_rp2350 *hil, uint64_t deadline) { (void)hil; return !hil_arm_fails && hil_now < deadline; }
bool probe_hil_rp2350_valid(probe_hil_rp2350 *hil) { (void)hil; return !hil_valid_fails; }
bool probe_hil_rp2350_sample(probe_hil_rp2350 *hil, uint16_t *inputs) { (void)hil; *inputs = 2; return !hil_sample_fails; }
bool probe_hil_rp2350_publish(probe_hil_rp2350 *hil, uint16_t outputs) {
    (void)hil; if (hil_publish_fails) return false; hil_driven = outputs; return true;
}
bool probe_hil_rp2350_release(probe_hil_rp2350 *hil) {
    (void)hil; hil_driven = 0;
    if (hil_release_fails) return false;
    return true;
}

uint16_t probe_capture_command(probe_resources *grants, const probe_packet *request, uint8_t *output,
                               size_t capacity, uint32_t *size) {
    assert(grants == &resources);
    switch (request->command) {
        case CMD_CAPTURE_START:
            assert(!acquired && request->size == 10 && probe_get16(request->payload + 6));
            captured_mask = probe_get16(request->payload + 6);
            acquired = true;
            ++starts;
            return 0;
        case CMD_CAPTURE_STATUS:
            assert(acquired && capacity >= 19);
            output[0] = complete ? 2 : 1;
            *size = 19;
            return 0;
        case CMD_CAPTURE_READ:
            assert(complete && capacity >= 8 && !probe_get16(request->payload) && probe_get16(request->payload + 2) == 4);
            probe_put16(output, 0);
            probe_put16(output + 2, captured_mask);
            probe_put16(output + 4, captured_mask);
            probe_put16(output + 6, 0);
            *size = 8;
            return 0;
        default: assert(false); return STATUS_INVALID;
    }
}

void probe_capture_cancel_finite(probe_resources *grants) {
    assert(grants == &resources && acquired);
    acquired = complete = false;
    ++releases;
}

uint32_t probe_macro_test_call(const uint8_t *entry, macro_context *context, const macro_event *event) {
    ++calls;
    if (event->kind == MACRO_SAMPLE && event->value != context->state[0]) {
        assert(event->endpoint == 1);
        context->result += entry[0];
        context->state[0] = event->value;
    } else if (event->kind == MACRO_MESSAGE) {
        context->result += event->value;
    }
    return MACRO_CONTINUE;
}

uint32_t probe_macro_v3_test_call(const uint8_t *entry, macro_v3_context *context, const macro_event *event) {
    (void)entry;
    uint8_t *data = context->data;
    uint32_t parameter;
    if (context->services->capabilities & MACRO_V3_HIL) {
        assert(context->services->parameter(context, 0, &parameter) && parameter == 3);
        if (event->kind == MACRO_BEGIN) assert(context->data_size == 8 && data[0] == 11 && !data[4]);
        else {
            bool level;
            assert(event->kind == MACRO_HIL_UPDATE && event->timestamp_us == 42);
            assert(context->services->level(context, 1, &level));
            assert(!context->services->output(context, 1, true));
            assert(!context->services->output(context, 3, true));
            assert(context->services->output(context, 2, level));
            assert(context->services->result(context, 0, 7));
            hil_now += hil_callback_delay;
            if (hil_module_fails) return MACRO_FAIL;
        }
        return MACRO_CONTINUE;
    }
    assert(context->services->version == 1 && (context->services->capabilities & MACRO_V3_CAPTURE));
    assert(context->services->parameter(context, 0, &parameter) && parameter == 3);
    if (event->kind == MACRO_BEGIN) {
        assert(context->data_size == 8 && data[0] == 11 && !data[4]);
    } else if (event->kind == MACRO_SAMPLE) {
        bool level;
        assert(context->services->level(context, event->endpoint, &level) && level == (event->value != 0));
        if (level) ++data[4];
    } else if (event->kind == MACRO_END) {
        assert(!context->services->result(context, 0, 101));
        assert(context->services->result(context, 0, data[4]));
    }
    return MACRO_CONTINUE;
}

static uint16_t command(uint16_t code, const uint8_t *data, uint32_t length) {
    const probe_packet packet = {.command = code, .payload = data, .size = length};
    reply_size = 0;
    return probe_macro_command(&state.session, NULL, &packet, reply, &reply_size, 0);
}

static uint16_t install(uint32_t revision, bool corrupt) {
    uint8_t chunk[4 + MACRO_HEADER_SIZE + 2] = {0};
    uint8_t *header = chunk + 4;
    assert(!command(CMD_MACRO_INFO, NULL, 0) && reply_size == 72);
    memcpy(header, "MAC1", 4);
    probe_put16(header + 4, MACRO_ABI);
    probe_put16(header + 6, MACRO_PASSIVE_DIGITAL);
    probe_put32(header + 8, probe_get32(reply));
    probe_put32(header + 12, revision);
    memcpy(header + 16, "counter", 7);
    memcpy(header + 32, "input", 5);
    probe_put32(header + 48, 2);
    probe_put32(header + 56, 4);
    header[64] = (uint8_t)revision;
    probe_put32(header + 60, probe_crc32(header + 64, 2) ^ corrupt);
    assert(!command(CMD_MACRO_UPLOAD, chunk, 36));
    uint8_t tail[38];
    probe_put32(tail, 32);
    memcpy(tail + 4, header + 32, sizeof tail - 4);
    assert(!command(CMD_MACRO_UPLOAD, tail, sizeof tail));
    probe_put32(chunk, sizeof chunk - 4);
    return command(CMD_MACRO_COMMIT, chunk, 4);
}

static void start(void) {
    uint8_t settings[27] = {0};
    probe_put32(settings, 10000);
    probe_put16(settings + 4, 4);
    settings[10] = 2;
    memcpy(settings + 11, "wrong", 5);
    assert(command(CMD_MACRO_START, settings, sizeof settings) == STATUS_INVALID && !acquired);
    memcpy(settings + 11, "input", 5);
    assert(!command(CMD_MACRO_START, settings, sizeof settings) && reply_size == 4 && acquired);
    memcpy(run_id, reply, 4);
}

static void check_result(uint32_t result) {
    complete = true;
    probe_macro_service(&resources, 1);
    probe_macro_service(&resources, 2);
    assert(!command(CMD_MACRO_POLL, run_id, 4) && reply_size == 9);
    assert(reply[0] == 2 && probe_get32(reply + 1) == result && probe_get32(reply + 5) == 4);
    assert(!acquired);
}

#include "hil/module_runtime.h"
uint32_t probe_module_test_call(module_context *context, uint32_t phase) {
    if (phase == MODULE_STEP) context->services->emit(1, context->parameters[0]);
    return MODULE_OK;
}

int main(void) {
    assert(!install(1, false));
    probe_macro_service(&resources, 0);
    assert(!starts && !calls);
    start();
    uint8_t stale[8];
    memcpy(stale, run_id, sizeof stale);
    probe_put32(run_id + 4, 10);
    assert(!command(CMD_MACRO_SEND, run_id, 8));
    assert(command(CMD_MACRO_SEND, run_id, 8) == STATUS_CONFLICT);
    check_result(12);
    assert(!install(2, false));
    assert(command(CMD_MACRO_POLL, stale, 4) == STATUS_CONFLICT);
    start();
    assert(command(CMD_MACRO_SEND, stale, 8) == STATUS_CONFLICT);
    check_result(4);
    assert(install(3, true) == STATUS_INVALID);
    start();
    check_result(4);
    start();
    assert(!command(CMD_MACRO_STOP, run_id, 4));
    assert(!command(CMD_MACRO_POLL, run_id, 4) && reply[0] == 3);
    assert(starts == releases && starts == 4);
    assert(command(CMD_MACRO_SAVE, NULL, 0) == STATUS_UNSUPPORTED);
    memset(flash, 0xff, sizeof flash);
    store_enabled = true;
    assert(!command(CMD_MACRO_LIST_SAVED, NULL, 0) && !reply[8]);
    resources.driver[0] = 1;
    assert(command(CMD_MACRO_SAVE, NULL, 0) == STATUS_CONFLICT);
    resources.driver[0] = 0;
    assert(!command(CMD_MACRO_SAVE, NULL, 0));
    unsigned before_boot = flash_operations;
    probe_macro_init();
    probe_macro_service(&resources, 0);
    assert(!probe_macro_active() && starts == 4 && flash_operations == before_boot);
    assert(!command(CMD_MACRO_INFO, NULL, 0) && !reply[8]);
    assert(!command(CMD_MACRO_LIST_SAVED, NULL, 0) && probe_get32(reply + 20) == 2);
    assert(!command(CMD_MACRO_RESTORE_INACTIVE, NULL, 0));
    unsigned previous_calls = calls;
    probe_macro_service(&resources, 0);
    assert(!probe_macro_active() && calls == previous_calls);
    assert(command(CMD_MACRO_POLL, run_id, 4) == STATUS_CONFLICT);
    assert(!command(CMD_MACRO_INFO, NULL, 0) && probe_get32(reply + 20) == 2);

    uint8_t scratch[MACRO_STORE_PACKAGE], valid[MACRO_HEADER_SIZE + 2], incompatible[sizeof valid];
    size_t bytes;
    assert(macro_store_load(probe_macro_board_store(), scratch, &bytes) == MACRO_STORE_OK && bytes == sizeof incompatible);
    memcpy(valid, scratch, bytes);
    for (unsigned variant = 0; variant < 3; ++variant) {
        memcpy(incompatible, valid, bytes);
        incompatible[variant == 0 ? 8 : variant == 1 ? 4 : MACRO_HEADER_SIZE] ^= 1;
        assert(macro_store_replace(probe_macro_board_store(), incompatible, bytes, scratch) == MACRO_STORE_OK);
        assert(command(CMD_MACRO_RESTORE_INACTIVE, NULL, 0) == STATUS_INVALID);
        assert(!command(CMD_MACRO_INFO, NULL, 0) && probe_get32(reply + 20) == 2);
    }
    assert(!command(CMD_MACRO_REMOVE_SAVED, NULL, 0));
    assert(!command(CMD_MACRO_LIST_SAVED, NULL, 0) && !reply[8]);
    assert(command(CMD_MACRO_RESTORE_INACTIVE, NULL, 0) == STATUS_CONFLICT);
    assert(!command(CMD_MACRO_INFO, NULL, 0) && probe_get32(reply + 20) == 2);
    assert(!command(CMD_MACRO_UNLOAD, NULL, 0));
    assert(!command(CMD_MACRO_INFO, NULL, 0) && !reply[8]);

    assert(!install(1, false));
    state.runtime_pinout = true;
    state.macro_command = probe_macro_command;
    state.macro_active = probe_macro_active;
    uint8_t settings[27] = {0};
    probe_put32(settings, 10000);
    probe_put16(settings + 4, 4);
    settings[10] = 2;
    memcpy(settings + 11, "input", 5);
    const probe_packet request = {PROBE_VERSION, 0, CMD_MACRO_START, 1, sizeof settings, settings};
    probe_reply dispatched;
    probe_dispatch(&state, &request, &dispatched, 0);
    assert((dispatched.packet.flags & PROBE_ERROR) && probe_get16(dispatched.data) == STATUS_DENIED);
    assert(!acquired && starts == 4);
    state.session.mode = PROBE_COOPERATIVE;
    const probe_packet routed_v3 = {PROBE_VERSION, 0, CMD_MACRO_V3_START, 3, 0, NULL};
    probe_dispatch(&state, &routed_v3, &dispatched, 0);
    assert((dispatched.packet.flags & PROBE_ERROR) && probe_get16(dispatched.data) == STATUS_CONFLICT);
    state.session.mode = PROBE_OBSERVE;
    state.pinout_mask = 1u << 2;
    probe_dispatch(&state, &request, &dispatched, 0);
    assert(!(dispatched.packet.flags & PROBE_ERROR) && dispatched.packet.size == 4 && acquired);
    memcpy(run_id, dispatched.data, 4);
    const probe_packet reconfigure = {PROBE_VERSION, 0, CMD_PINOUT_SET, 2, 0, NULL};
    probe_dispatch(&state, &reconfigure, &dispatched, 0);
    assert((dispatched.packet.flags & PROBE_ERROR) && probe_get16(dispatched.data) == STATUS_CONFLICT);
    check_result(2);
    assert(starts == 5 && releases == 5);

    uint8_t package[MACRO_V3_FIXED_HEADER + 2 * MACRO_V3_ENDPOINT_BYTES + 2 * MACRO_V3_FIELD_BYTES + 6] = {0};
    memcpy(package, "MAC3", 4);
    probe_put16(package + 4, MACRO_V3_ABI);
    probe_put16(package + 6, MACRO_V3_CAPTURE);
    assert(!command(CMD_MACRO_INFO, NULL, 0));
    uint32_t base = probe_get32(reply);
    probe_put32(package + 8, base);
    probe_put32(package + 12, 1);
    memcpy(package + 16, "multi", 5);
    probe_put32(package + 32, 2);
    probe_put32(package + 40, 4);
    probe_put32(package + 44, 8);
    package[52] = 2; package[53] = 1; package[54] = 1;
    probe_put32(package + 56, 4);
    probe_put32(package + 60, sizeof package - 6);
    memcpy(package + 64, "first", 5);
    probe_put32(package + 80, MACRO_V3_CAPTURE);
    memcpy(package + 84, "second", 6);
    probe_put32(package + 100, MACRO_V3_CAPTURE);
    memcpy(package + 104, "threshold", 9);
    probe_put32(package + 120, MACRO_V3_U32);
    probe_put32(package + 128, 10);
    memcpy(package + 132, "count", 5);
    probe_put32(package + 148, MACRO_V3_U32);
    probe_put32(package + 156, 100);
    package[sizeof package - 4] = 11;
    probe_put32(package + 48, probe_crc32(package + sizeof package - 6, 6));
    assert(probe_macro_validate(package, sizeof package, base));
    probe_put16(package + 6, MACRO_V3_EDGES);
    assert(!probe_macro_validate(package, sizeof package, base));
    probe_put32(package + 80, MACRO_V3_EDGES);
    probe_put32(package + 100, MACRO_V3_EDGES);
    assert(probe_macro_validate(package, sizeof package, base));
    probe_put16(package + 6, MACRO_V3_TIMED);
    assert(!probe_macro_validate(package, sizeof package, base));
    probe_put32(package + 100, MACRO_V3_TIMED);
    assert(probe_macro_validate(package, sizeof package, base));
    probe_put32(package + 80, MACRO_V3_TIMED);
    assert(!probe_macro_validate(package, sizeof package, base));
    probe_put16(package + 6, MACRO_V3_HIL);
    assert(!probe_macro_validate(package, sizeof package, base));
    probe_put32(package + 80, MACRO_V3_CAPTURE);
    assert(probe_macro_validate(package, sizeof package, base));
    uint8_t hil_upload[sizeof package + 4] = {0};
    memcpy(hil_upload + 4, package, sizeof package);
    assert(!command(CMD_MACRO_UPLOAD, hil_upload, sizeof hil_upload));
    probe_put32(hil_upload, sizeof package);
    assert(!command(CMD_MACRO_COMMIT, hil_upload, 4));
    assert(command(CMD_MACRO_V3_START, NULL, 0) == STATUS_DENIED && !acquired);
    uint32_t hil_crc = probe_crc32(package, sizeof package - 6);
    uint8_t hil_settings[22] = {0};
    probe_put32(hil_settings, 100);
    hil_settings[6] = 2;
    hil_settings[7] = 1;
    probe_put32(hil_settings + 8, hil_crc);
    hil_settings[12] = 1;
    hil_settings[13] = 2;
    probe_put32(hil_settings + 14, 3);
    probe_put32(hil_settings + 18, 1000);
    state.session.mode = PROBE_COOPERATIVE;
    state.session.deadline_us = 250000;
    probe_put32(hil_settings + 8, hil_crc ^ 1);
    assert(command(CMD_MACRO_V3_START, hil_settings, sizeof hil_settings) == STATUS_CONFLICT);
    probe_put32(hil_settings + 8, hil_crc);
    assert(!command(CMD_MACRO_V3_START, hil_settings, sizeof hil_settings) && reply_size == 4);
    assert(command(CMD_MACRO_UPLOAD, hil_upload, sizeof hil_upload) == STATUS_CONFLICT);
    memcpy(run_id, reply, 4);
    hil_now = 42;
    probe_macro_service(&resources, 42);
    assert(!command(CMD_MACRO_POLL, run_id, 4) && reply_size == 39 && reply[0] == 1 && probe_get32(reply + 5) == 1 && hil_driven == 4);
    assert(probe_get16(reply + 35) == 2 && probe_get16(reply + 37) == 4);
    assert(!command(CMD_MACRO_V3_RESULTS, run_id, 4) && reply[0] == 1 && probe_get32(reply + 1) == 7);
    hil_release_fails = true;
    assert(command(CMD_MACRO_STOP, run_id, 4) == STATUS_DENIED && probe_macro_active());
    assert(!command(CMD_MACRO_POLL, run_id, 4) && reply[26]);
    hil_release_fails = false;
    probe_macro_service(&resources, 43);
    assert(!probe_macro_active());
    hil_now = 0;
    hil_acquire_fails = hil_release_fails = true;
    assert(command(CMD_MACRO_V3_START, hil_settings, sizeof hil_settings) == STATUS_DENIED && probe_macro_active());
    assert(command(CMD_MACRO_V3_START, hil_settings, sizeof hil_settings) == STATUS_CONFLICT);
    hil_acquire_fails = hil_release_fails = false;
    probe_macro_service(&resources, 0);
    assert(!probe_macro_active());
    hil_arm_fails = true;
    assert(command(CMD_MACRO_V3_START, hil_settings, sizeof hil_settings) == STATUS_DENIED && !probe_macro_active());
    hil_arm_fails = false;
    assert(!command(CMD_MACRO_V3_START, hil_settings, sizeof hil_settings));
    memcpy(run_id, reply, 4);
    hil_sample_fails = true;
    probe_macro_service(&resources, 0);
    assert(!command(CMD_MACRO_POLL, run_id, 4) && reply[0] == 4 && reply[25] == 4);
    hil_sample_fails = false;
    assert(!command(CMD_MACRO_V3_START, hil_settings, sizeof hil_settings));
    memcpy(run_id, reply, 4);
    hil_now = 42;
    hil_module_fails = true;
    probe_macro_service(&resources, 42);
    assert(!command(CMD_MACRO_POLL, run_id, 4) && reply[0] == 4 && reply[25] == 5 && !hil_driven);
    hil_module_fails = false;
    hil_now = 0;
    assert(!command(CMD_MACRO_V3_START, hil_settings, sizeof hil_settings));
    memcpy(run_id, reply, 4);
    hil_now = 42;
    hil_callback_delay = 100;
    probe_macro_service(&resources, 42);
    assert(!command(CMD_MACRO_POLL, run_id, 4) && reply[0] == 7 && reply[25] == 9 && probe_get32(reply + 13) == 1 && !hil_driven);
    hil_callback_delay = 0;
    hil_now = 0;
    assert(!command(CMD_MACRO_V3_START, hil_settings, sizeof hil_settings));
    memcpy(run_id, reply, 4);
    hil_now = 42;
    hil_publish_fails = true;
    probe_macro_service(&resources, 42);
    assert(!command(CMD_MACRO_POLL, run_id, 4) && reply[0] == 4 && reply[25] == 7 && !hil_driven);
    hil_publish_fails = false;
    hil_now = 0;
    assert(!command(CMD_MACRO_V3_START, hil_settings, sizeof hil_settings));
    memcpy(run_id, reply, 4);
    hil_valid_fails = true;
    probe_macro_service(&resources, 0);
    assert(!command(CMD_MACRO_POLL, run_id, 4) && reply[0] == 4 && reply[25] == 3);
    hil_valid_fails = false;
    hil_now = 0;
    assert(!command(CMD_MACRO_V3_START, hil_settings, sizeof hil_settings));
    memcpy(run_id, reply, 4);
    hil_now = 1000;
    probe_macro_service(&resources, 1000);
    assert(!command(CMD_MACRO_POLL, run_id, 4) && reply[0] == 6 && reply[25] == 10 && !hil_driven);
    hil_now = 0;
    state.session.mode = PROBE_OBSERVE;
    probe_put32(package + 100, MACRO_V3_CAPTURE);
    assert(!probe_macro_validate(package, sizeof package, base));
    probe_put16(package + 6, MACRO_V3_CAPTURE);
    probe_put32(package + 80, MACRO_V3_CAPTURE);
    probe_put32(package + 100, MACRO_V3_CAPTURE);
    uint8_t upload[sizeof package + 4] = {0};
    memcpy(upload + 4, package, sizeof package);
    assert(!command(CMD_MACRO_UPLOAD, upload, sizeof upload));
    probe_put32(upload, sizeof package);
    assert(!command(CMD_MACRO_COMMIT, upload, 4));
    assert(!command(CMD_MACRO_INFO, NULL, 0) && probe_get32(reply + 20) == 1);
    assert(command(CMD_MACRO_START, settings, sizeof settings) == STATUS_UNSUPPORTED && !acquired);
    assert(!probe_macro_validate(package, sizeof package, base + 32));
    memcpy(package + 84, package + 64, 16);
    assert(!probe_macro_validate(package, sizeof package, base));
    memcpy(package + 84, "second", 7);
    package[sizeof package - 1] ^= 1;
    assert(!probe_macro_validate(package, sizeof package, base));

    uint8_t settings_v3[18] = {0};
    probe_put32(settings_v3, 10000);
    probe_put16(settings_v3 + 4, 4);
    settings_v3[6] = 2; settings_v3[7] = 1;
    probe_put32(settings_v3 + 8, probe_crc32(package, sizeof package - 6));
    settings_v3[12] = 1; settings_v3[13] = 2;
    probe_put32(settings_v3 + 14, 3);
    const probe_packet start_v3 = {PROBE_VERSION, 0, CMD_MACRO_V3_START, 3, sizeof settings_v3, settings_v3};
    probe_dispatch(&state, &start_v3, &dispatched, 0);
    assert((dispatched.packet.flags & PROBE_ERROR) && probe_get16(dispatched.data) == STATUS_DENIED && !acquired);
    state.pinout_mask |= 1u << 1;
    settings_v3[8] ^= 1;
    probe_dispatch(&state, &start_v3, &dispatched, 0);
    assert((dispatched.packet.flags & PROBE_ERROR) && probe_get16(dispatched.data) == STATUS_CONFLICT && !acquired);
    settings_v3[8] ^= 1;
    probe_put32(settings_v3 + 14, 11);
    probe_dispatch(&state, &start_v3, &dispatched, 0);
    assert((dispatched.packet.flags & PROBE_ERROR) && probe_get16(dispatched.data) == STATUS_INVALID && !acquired);
    probe_put32(settings_v3 + 14, 3);
    for (unsigned iteration = 0; iteration < 2; ++iteration) {
        probe_dispatch(&state, &start_v3, &dispatched, 0);
        assert(!(dispatched.packet.flags & PROBE_ERROR) && acquired && captured_mask == 6);
        memcpy(run_id, dispatched.data, 4);
        complete = true;
        probe_macro_service(&resources, 1);
        probe_macro_service(&resources, 2);
        assert(!acquired && !command(CMD_MACRO_V3_RESULTS, run_id, 4));
        assert(reply_size == 5 && reply[0] == 1 && probe_get32(reply + 1) == 4);
    }

    uint8_t large_chunk[904] = {0};
    const uint32_t large_size = MACRO_TIMED_HEADER_SIZE + MACRO_V3_IMAGE_LIMIT + MACRO_V3_DATA_LIMIT;
    for (uint32_t offset = 0; offset < large_size;) {
        uint32_t length = large_size - offset;
        if (length > sizeof large_chunk - 4) length = sizeof large_chunk - 4;
        probe_put32(large_chunk, offset);
        assert(!command(CMD_MACRO_UPLOAD, large_chunk, length + 4));
        offset += length;
    }
    probe_put32(large_chunk, large_size);
    assert(command(CMD_MACRO_COMMIT, large_chunk, 4) == STATUS_INVALID);
    assert(!command(CMD_MACRO_INFO, NULL, 0) && probe_get32(reply + 20) == 1);
    probe_dispatch(&state, &start_v3, &dispatched, 0);
    assert(!(dispatched.packet.flags & PROBE_ERROR) && acquired);
    memcpy(run_id, dispatched.data, 4);
    complete = true;
    probe_macro_service(&resources, 1);
    probe_macro_service(&resources, 2);
    assert(!command(CMD_MACRO_V3_RESULTS, run_id, 4) && probe_get32(reply + 1) == 4);

    assert(command(CMD_BENCH_CAPS, NULL, 0) == STATUS_UNSUPPORTED);
    memset(bench_flash, 0xff, sizeof bench_flash);
    bench_enabled = true;
    assert(!command(CMD_BENCH_CAPS, NULL, 0) && reply_size == 17 && reply[16]);
    assert(!command(CMD_BENCH_SAVE, NULL, 0));
    assert(!install(2, false));
    assert(!command(CMD_BENCH_SAVE, NULL, 0));
    const uint8_t configuration[] = "{\"version\":1,\"kind\":\"fixture\"}";
    uint8_t configuration_chunk[4 + sizeof configuration] = {0};
    memcpy(configuration_chunk + 4, configuration, sizeof configuration);
    assert(!command(CMD_BENCH_UPLOAD, configuration_chunk, sizeof configuration_chunk));
    uint8_t record_request[28] = {0};
    probe_put32(record_request, BENCH_STORE_CONFIG);
    memcpy(record_request + 4, "fixture", 7);
    probe_put32(record_request + 20, sizeof configuration);
    probe_put32(record_request + 24, probe_crc32(configuration, sizeof configuration) ^ 1);
    assert(command(CMD_BENCH_COMMIT, record_request, 28) == STATUS_INVALID);
    assert(!command(CMD_BENCH_UPLOAD, configuration_chunk, sizeof configuration_chunk));
    probe_put32(record_request + 24, probe_crc32(configuration, sizeof configuration));
    assert(!command(CMD_BENCH_COMMIT, record_request, 28));
    probe_put32(record_request + 20, 0);
    probe_put16(record_request + 24, sizeof configuration);
    assert(!command(CMD_BENCH_READ, record_request, 26));
    assert(reply_size == sizeof configuration && !memcmp(reply, configuration, sizeof configuration));
    probe_put32(record_request, UINT32_MAX);
    assert(!command(CMD_BENCH_LIST, record_request, 4) && probe_get32(reply + 4) == 3);
    probe_macro_init();
    assert(!command(CMD_MACRO_INFO, NULL, 0) && !reply[8]);
    memset(record_request, 0, sizeof record_request);
    probe_put32(record_request, BENCH_STORE_MODULE);
    memcpy(record_request + 4, "multi", 5);
    assert(!command(CMD_BENCH_RESTORE, record_request, 20));
    probe_dispatch(&state, &start_v3, &dispatched, 0);
    assert(!(dispatched.packet.flags & PROBE_ERROR) && acquired);
    assert(command(CMD_BENCH_SAVE, NULL, 0) == STATUS_CONFLICT);
    memcpy(run_id, dispatched.data, 4);
    complete = true;
    probe_macro_service(&resources, 1);
    probe_macro_service(&resources, 2);
    assert(!command(CMD_MACRO_V3_RESULTS, run_id, 4) && probe_get32(reply + 1) == 4);
    assert(!command(CMD_BENCH_REMOVE, record_request, 20));
    assert(command(CMD_BENCH_RESTORE, record_request, 20) == STATUS_CONFLICT);
}