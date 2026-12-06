#include "macro/module.h"
#include "macro/runtime.h"
#include "macro/store.h"
#include "analyzer/capture.h"
#include <assert.h>
#include <string.h>

static uint32_t calls, starts, releases, reply_size;
static uint8_t reply[72], run_id[8];
static bool complete, acquired;
static probe_state state = {.session = {.mode = PROBE_OBSERVE}};
#define resources (state.session.resources)

enum { SLOT_BYTES = 8192 };
static uint8_t flash[2 * SLOT_BYTES];
static bool store_enabled;
static unsigned flash_operations;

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

uint16_t probe_capture_command(probe_resources *grants, const probe_packet *request, uint8_t *output,
                               size_t capacity, uint32_t *size) {
    assert(grants == &resources);
    switch (request->command) {
        case CMD_CAPTURE_START:
            assert(!acquired && request->size == 10 && probe_get16(request->payload + 6) == 4);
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
            probe_put16(output + 2, 4);
            probe_put16(output + 4, 4);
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
    state.pinout_mask = 1u << 2;
    probe_dispatch(&state, &request, &dispatched, 0);
    assert(!(dispatched.packet.flags & PROBE_ERROR) && dispatched.packet.size == 4 && acquired);
    memcpy(run_id, dispatched.data, 4);
    const probe_packet reconfigure = {PROBE_VERSION, 0, CMD_PINOUT_SET, 2, 0, NULL};
    probe_dispatch(&state, &reconfigure, &dispatched, 0);
    assert((dispatched.packet.flags & PROBE_ERROR) && probe_get16(dispatched.data) == STATUS_CONFLICT);
    check_result(2);
    assert(starts == 5 && releases == 5);
}