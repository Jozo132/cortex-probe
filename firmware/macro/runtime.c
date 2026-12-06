#include "macro/runtime.h"
#include "macro/module.h"
#include "analyzer/capture.h"
#include "scheduler/timed_io.h"
#if PROBE_MACRO_PERSISTENCE
#include "macro/store.h"
#endif
#include <string.h>

enum { RUN_NONE, RUN_ACTIVE, RUN_DONE, RUN_STOPPED, RUN_FAILED, RUN_OVERFLOW, RUN_TIMEOUT, RUN_MISSED };

static _Alignas(32) uint8_t image[MACRO_IMAGE_LIMIT];
static uint8_t staging[MACRO_TIMED_HEADER_SIZE + MACRO_IMAGE_LIMIT], manifest[MACRO_TIMED_HEADER_SIZE];
static size_t received;
static uint32_t motion_identity;
static struct {
    macro_context context;
    uint64_t deadline;
    uint32_t id, parameter, message, offset, count, mask;
    uint32_t late, rejected, pulses;
    uint8_t state, pulse_reply;
    bool began, pending, timed, reply_pending;
} run;

#ifdef PROBE_MACRO_NATIVE_TEST
uint32_t probe_macro_test_call(const uint8_t *entry, macro_context *context, const macro_event *event);
#endif

static uint16_t capture(probe_resources *resources, uint16_t command, const uint8_t *payload, uint32_t size,
                        uint8_t *reply, size_t capacity) {
    probe_packet request = {.command = command, .payload = payload, .size = size};
    uint32_t written = 0;
    return probe_capture_command(resources, &request, reply, capacity, &written);
}

void probe_macro_init(void) {
    received = 0;
    memset(manifest, 0, sizeof manifest);
    memset(&run, 0, sizeof run);
}

bool probe_macro_active(void) { return run.state == RUN_ACTIVE; }

uint32_t probe_macro_motion_identity(void) {
    const uint8_t endpoint[16] = "signed-step";
    if (!manifest[0] || probe_get16(manifest + 4) != MACRO_ABI || probe_macro_active() ||
        memcmp(manifest + 32, endpoint, sizeof endpoint)) return 0;
    return motion_identity == UINT32_MAX ? 0 : motion_identity;
}

bool probe_macro_motion_invoke(uint32_t identity, int direction, uint32_t tick, int *command) {
    if (!identity || identity != probe_macro_motion_identity() || (direction != -1 && direction != 1)) return false;
    macro_context context = {0};
    const macro_event event = {.kind = MACRO_SIGNED_STEP, .endpoint = 1, .sample_index = tick, .value = (uint32_t)direction};
    const uint8_t *entry = image + probe_get32(manifest + 52);
#ifdef PROBE_MACRO_NATIVE_TEST
    uint32_t action = probe_macro_test_call(entry, &context, &event);
#else
    uint32_t action = ((macro_entry)((uintptr_t)entry | 1u))(&context, &event);
#endif
    if (action == MACRO_CONTINUE) { *command = 0; return true; }
    if (action != MACRO_GENERATE_STEP || (context.result != 1 && context.result != UINT32_MAX)) return false;
    *command = context.result == 1 ? 1 : -1;
    return true;
}

static void finish(probe_resources *resources, uint8_t result) {
#if PROBE_PROFILE_CONNECTED
    if (run.timed) probe_timed_io_stop();
    else
#endif
        probe_capture_cancel_finite(resources);
    run.pending = false;
    run.state = result;
}

void probe_macro_cancel(probe_resources *resources) {
    received = 0;
    if (probe_macro_active()) finish(resources, RUN_STOPPED);
}

static bool invoke(probe_resources *resources, uint32_t kind, uint32_t value, uint32_t timestamp) {
#if PROBE_PROFILE_CONNECTED
    const bool timed = run.timed;
    const uint32_t run_id = run.id;
    if (timed && !probe_timed_io_callback_begin()) {
        finish(resources, RUN_TIMEOUT);
        return false;
    }
    run.context.pulse_width_us = 0;
#endif
    uint32_t endpoint = kind == MACRO_EDGE || kind == MACRO_SAMPLE ? 1u :
                        kind == MACRO_OUTPUT || kind == MACRO_OUTPUT_DONE ? 2u : 0u;
    macro_event event = {kind, endpoint, run.offset, value, run.parameter, timestamp};
    if (kind == MACRO_SAMPLE || kind == MACRO_EDGE) ++run.offset;
    const uint8_t *entry = image + probe_get32(manifest + 52);
#ifdef PROBE_MACRO_NATIVE_TEST
    uint32_t action = probe_macro_test_call(entry, &run.context, &event);
#else
    uint32_t action = ((macro_entry)((uintptr_t)entry | 1u))(&run.context, &event);
#endif
#if PROBE_PROFILE_CONNECTED
    if (run.id != run_id || !probe_macro_active()) return false;
    if (timed && !probe_timed_io_callback_end()) {
        finish(resources, RUN_TIMEOUT);
        return false;
    }
    if (timed && action == MACRO_PULSE && (kind == MACRO_EDGE || kind == MACRO_MESSAGE)) {
        run.pulse_reply = probe_timed_io_pulse(run.context.pulse_at_us, run.context.pulse_width_us, run.context.pulse_level);
        run.reply_pending = true;
        if (run.pulse_reply == TIMED_PULSE_LATE) ++run.late;
        else if (run.pulse_reply != TIMED_PULSE_OK) ++run.rejected;
        return true;
    }
#endif
    if (action != MACRO_CONTINUE || kind == MACRO_END) {
        finish(resources, action <= MACRO_FINISH ? RUN_DONE : RUN_FAILED);
        return false;
    }
    return true;
}

#if PROBE_PROFILE_CONNECTED
static void service_timed(probe_resources *resources) {
    if (!run.began) {
        run.began = true;
        if (!invoke(resources, MACRO_BEGIN, 0, 0)) return;
    }
    if (run.reply_pending) {
        run.reply_pending = false;
        if (!invoke(resources, MACRO_OUTPUT, run.pulse_reply, 0)) return;
    }
    if (run.pending) {
        run.pending = false;
        run.parameter = run.message;
        if (!invoke(resources, MACRO_MESSAGE, run.message, 0)) return;
    }
    if (run.offset == run.count && !probe_timed_io_pending()) {
        (void)invoke(resources, MACRO_END, 0, 0);
        return;
    }
    uint32_t stamp, level;
    switch (probe_timed_io_next(&stamp, &level)) {
        case TIMED_IO_EDGE:
            if (run.offset < run.count) (void)invoke(resources, MACRO_EDGE, level, stamp);
            break;
        case TIMED_IO_PULSE_DONE:
            ++run.pulses;
            (void)invoke(resources, MACRO_OUTPUT_DONE, 0, 0);
            break;
        case TIMED_IO_MISSED: ++run.late; finish(resources, RUN_MISSED); break;
        case TIMED_IO_EXPIRED: finish(resources, RUN_TIMEOUT); break;
        case TIMED_IO_OVERFLOW: finish(resources, RUN_OVERFLOW); break;
        default: break;
    }
}
#endif

void probe_macro_service(probe_resources *resources, uint64_t now) {
    if (!probe_macro_active()) return;
    if (now >= run.deadline) { finish(resources, RUN_TIMEOUT); return; }
#if PROBE_PROFILE_CONNECTED
    if (run.timed) { service_timed(resources); return; }
#endif
    uint8_t status[19];
    if (capture(resources, CMD_CAPTURE_STATUS, NULL, 0, status, sizeof status)) {
        finish(resources, RUN_FAILED);
        return;
    }
    if (status[0] == 1) return;
    if (status[0] != 2) {
        finish(resources, status[0] == 3 ? RUN_OVERFLOW : status[0] == 4 ? RUN_TIMEOUT : RUN_FAILED);
        return;
    }
    if (!run.began) {
        run.began = true;
        if (!invoke(resources, MACRO_BEGIN, 0, 0)) return;
    }
    if (run.pending) {
        run.pending = false;
        if (!invoke(resources, MACRO_MESSAGE, run.message, 0)) return;
    }
    if (run.offset == run.count) { (void)invoke(resources, MACRO_END, 0, 0); return; }
    uint8_t range[4], samples[32];
    uint16_t count = (uint16_t)(run.count - run.offset);
    if (count > 16) count = 16;
    probe_put16(range, (uint16_t)run.offset);
    probe_put16(range + 2, count);
    if (capture(resources, CMD_CAPTURE_READ, range, sizeof range, samples, sizeof samples)) {
        finish(resources, RUN_FAILED);
        return;
    }
    for (uint16_t sample = 0; sample < count; ++sample)
        if (!invoke(resources, MACRO_SAMPLE, (probe_get16(samples + 2 * sample) & run.mask) != 0, 0)) return;
}

static void begin_run(uint32_t count, uint32_t parameter, uint64_t deadline, bool timed, uint8_t *reply, uint32_t *size) {
    if (++run.id == 0) ++run.id;
    memset(&run.context, 0, sizeof run.context);
    run.offset = run.late = run.rejected = run.pulses = 0;
    run.count = count;
    run.parameter = parameter;
    run.deadline = deadline;
    run.timed = timed;
    run.began = run.pending = run.reply_pending = false;
    run.state = RUN_ACTIVE;
    probe_put32(reply, run.id);
    *size = 4;
}

static uint16_t package_header(const uint8_t *package, size_t size, size_t *header) {
    if (!probe_macro_validate(package, size, (uint32_t)(uintptr_t)image)) return STATUS_INVALID;
    *header = probe_get16(package + 4) == MACRO_TIMED_ABI ? MACRO_TIMED_HEADER_SIZE : MACRO_HEADER_SIZE;
#if !PROBE_PROFILE_CONNECTED
    if (*header == MACRO_TIMED_HEADER_SIZE) return STATUS_UNSUPPORTED;
#endif
    return 0;
}

static void accept_package(const uint8_t *package, size_t size, size_t header) {
    memcpy(image, package + header, size - header);
#ifndef PROBE_MACRO_NATIVE_TEST
    __asm volatile("dsb\n isb" ::: "memory");
#endif
    memcpy(manifest, package, header);
    if (motion_identity != UINT32_MAX) ++motion_identity;
    run.state = RUN_NONE;
}

static void reply_slot(uint8_t *reply, uint32_t *size, const uint8_t *header, size_t length) {
    probe_put32(reply, (uint32_t)(uintptr_t)image);
    probe_put16(reply + 4, MACRO_ABI);
    probe_put16(reply + 6, MACRO_IMAGE_LIMIT);
    if (header) memcpy(reply + 8, header, length);
    else memset(reply + 8, 0, length);
    *size = 8 + (uint32_t)length;
}

#if PROBE_MACRO_PERSISTENCE
static uint16_t persist(probe_session *session, uint16_t command, uint8_t *reply, uint32_t *size) {
    const macro_store *store = probe_macro_board_store();
    if (!store) return STATUS_UNSUPPORTED;
    if (session->mode != PROBE_OBSERVE || received) return STATUS_CONFLICT;
    for (size_t index = 0; index < PROBE_RESOURCE_SLOTS; ++index)
        if (session->resources.driver[index] || session->resources.observers[index]) return STATUS_CONFLICT;

    static uint8_t scratch[MACRO_STORE_PACKAGE];
    size_t bytes, header;
    if (command == CMD_MACRO_SAVE) {
        if (!manifest[0]) return STATUS_CONFLICT;
        header = probe_get16(manifest + 4) == MACRO_TIMED_ABI ? MACRO_TIMED_HEADER_SIZE : MACRO_HEADER_SIZE;
        bytes = header + probe_get32(manifest + 48);
        memcpy(staging, manifest, header);
        memcpy(staging + header, image, bytes - header);
        uint16_t status = package_header(staging, bytes, &header);
        if (status) return status;
        return macro_store_replace(store, staging, bytes, scratch) == MACRO_STORE_OK ? 0 : STATUS_CONFLICT;
    }
    if (command == CMD_MACRO_REMOVE_SAVED)
        return macro_store_replace(store, NULL, 0, scratch) == MACRO_STORE_OK ? 0 : STATUS_CONFLICT;

    macro_store_result result = macro_store_load(store, scratch, &bytes);
    if (result == MACRO_STORE_EMPTY && command == CMD_MACRO_LIST_SAVED) {
        reply_slot(reply, size, NULL, MACRO_HEADER_SIZE);
        return 0;
    }
    if (result != MACRO_STORE_OK) return STATUS_CONFLICT;
    uint16_t status = package_header(scratch, bytes, &header);
    if (status) return status;
    if (command == CMD_MACRO_LIST_SAVED) reply_slot(reply, size, scratch, header);
    else accept_package(scratch, bytes, header);
    return 0;
}
#endif

uint16_t probe_macro_command(probe_session *session, const probe_gpio_io *gpio, const probe_packet *request,
                             uint8_t *reply, uint32_t *size, uint64_t now) {
    probe_resources *resources = &session->resources;
    (void)gpio;
    const uint8_t *data = request->payload;
    if (request->command == CMD_MACRO_INFO) {
        if (request->size) return STATUS_INVALID;
        uint32_t header = probe_get16(manifest + 4) == MACRO_TIMED_ABI ? MACRO_TIMED_HEADER_SIZE : MACRO_HEADER_SIZE;
        reply_slot(reply, size, manifest, header);
        return 0;
    }
    if (request->command >= CMD_MACRO_POLL && request->command <= CMD_MACRO_STOP) {
        if (request->size != (request->command == CMD_MACRO_SEND ? 8u : 4u)) return STATUS_INVALID;
        if (run.state == RUN_NONE || probe_get32(data) != run.id) return STATUS_CONFLICT;
        if (request->command == CMD_MACRO_POLL) {
            reply[0] = run.state;
            probe_put32(reply + 1, run.context.result);
            probe_put32(reply + 5, run.offset);
            *size = 9;
            if (run.timed) {
                probe_put32(reply + 9, run.late);
                probe_put32(reply + 13, run.rejected);
                probe_put32(reply + 17, run.pulses);
                *size = 21;
            }
        } else if (!probe_macro_active()) return STATUS_CONFLICT;
        else if (request->command == CMD_MACRO_STOP) finish(resources, RUN_STOPPED);
        else {
            if (run.pending) return STATUS_CONFLICT;
            run.message = probe_get32(data + 4);
            run.pending = true;
        }
        return 0;
    }
    if (probe_macro_active()) return STATUS_CONFLICT;
    switch (request->command) {
        case CMD_MACRO_UPLOAD: {
            if (request->size <= 4) return STATUS_INVALID;
            uint32_t offset = probe_get32(data), length = request->size - 4;
            if (offset > sizeof staging || length > sizeof staging - offset || (offset && offset != received))
                return STATUS_INVALID;
            memcpy(staging + offset, data + 4, length);
            received = offset + length;
            return 0;
        }
        case CMD_MACRO_COMMIT: {
            size_t header;
            uint16_t status = request->size == 4 && probe_get32(data) == received ?
                package_header(staging, received, &header) : STATUS_INVALID;
            if (!status) accept_package(staging, received, header);
            received = 0;
            return status;
        }
#if PROBE_MACRO_PERSISTENCE
        case CMD_MACRO_SAVE: case CMD_MACRO_LIST_SAVED: case CMD_MACRO_RESTORE_INACTIVE: case CMD_MACRO_REMOVE_SAVED:
            if (request->size) return STATUS_INVALID;
            return persist(session, request->command, reply, size);
#endif
        case CMD_MACRO_UNLOAD:
            if (request->size) return STATUS_INVALID;
            memset(manifest, 0, sizeof manifest);
            if (motion_identity != UINT32_MAX) ++motion_identity;
            received = 0;
            run.state = RUN_NONE;
            return 0;
        case CMD_MACRO_START: {
            if (!manifest[0]) return STATUS_CONFLICT;
#if PROBE_PROFILE_CONNECTED
            if (probe_get16(manifest + 4) == MACRO_TIMED_ABI) {
                if (session->mode != PROBE_COOPERATIVE) return STATUS_DENIED;
                if (request->size != 42 || memcmp(data + 10, manifest + 32, 16) ||
                    memcmp(data + 26, manifest + 64, 16)) return STATUS_INVALID;
                uint32_t duration = probe_get32(data);
                if (duration < 10 || duration > 10000) return STATUS_INVALID;
                uint64_t deadline = now + (uint64_t)duration * 1000;
                uint16_t status = probe_timed_io_start(session, gpio, data[8], data[9], deadline);
                if (status) return status;
                begin_run(probe_get32(manifest + 56), probe_get32(data + 4), deadline, true, reply, size);
                return 0;
            }
#endif
            if (session->mode != PROBE_OBSERVE) return STATUS_DENIED;
            if (request->size != 27 || memcmp(data + 11, manifest + 32, 16) || data[10] > 15 || !probe_get16(data + 4) ||
                probe_get16(data + 4) > probe_get32(manifest + 56)) return STATUS_INVALID;
            uint8_t settings[10] = {0};
            uint16_t mask = (uint16_t)(1u << data[10]);
            memcpy(settings, data, 6);
            probe_put16(settings + 6, mask);
            uint16_t status = capture(resources, CMD_CAPTURE_START, settings, sizeof settings, NULL, 0);
            if (status) return status;
            run.mask = mask;
            begin_run(probe_get16(data + 4), probe_get32(data + 6), now + 2000000u, false, reply, size);
            return 0;
        }
        default: return STATUS_UNSUPPORTED;
    }
}