#include "macro/runtime.h"
#include "macro/module.h"
#include "analyzer/capture.h"
#include <string.h>

enum { RUN_NONE, RUN_ACTIVE, RUN_DONE, RUN_STOPPED, RUN_FAILED, RUN_OVERFLOW, RUN_TIMEOUT };

static _Alignas(32) uint8_t image[MACRO_IMAGE_LIMIT];
static uint8_t staging[MACRO_HEADER_SIZE + MACRO_IMAGE_LIMIT], manifest[MACRO_HEADER_SIZE];
static size_t received;
static struct {
    macro_context context;
    uint64_t deadline;
    uint32_t id, parameter, message, offset, count, mask;
    uint8_t state;
    bool began, pending;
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

bool probe_macro_active(void) { return run.state == RUN_ACTIVE; }

static void finish(probe_resources *resources, uint8_t result) {
    probe_capture_cancel_finite(resources);
    run.pending = false;
    run.state = result;
}

void probe_macro_cancel(probe_resources *resources) {
    received = 0;
    if (probe_macro_active()) finish(resources, RUN_STOPPED);
}

static bool invoke(probe_resources *resources, uint32_t kind, uint32_t value) {
    macro_event event = {kind, kind == MACRO_SAMPLE ? 1u : 0u, run.offset, value, run.parameter};
    if (kind == MACRO_SAMPLE) ++run.offset;
    const uint8_t *entry = image + probe_get32(manifest + 52);
#ifdef PROBE_MACRO_NATIVE_TEST
    uint32_t action = probe_macro_test_call(entry, &run.context, &event);
#else
    uint32_t action = ((macro_entry)((uintptr_t)entry | 1u))(&run.context, &event);
#endif
    if (action != MACRO_CONTINUE || kind == MACRO_END) {
        finish(resources, action <= MACRO_FINISH ? RUN_DONE : RUN_FAILED);
        return false;
    }
    return true;
}

void probe_macro_service(probe_resources *resources, uint64_t now) {
    if (!probe_macro_active()) return;
    if (now >= run.deadline) { finish(resources, RUN_TIMEOUT); return; }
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
        if (!invoke(resources, MACRO_BEGIN, 0)) return;
    }
    if (run.pending) {
        run.pending = false;
        if (!invoke(resources, MACRO_MESSAGE, run.message)) return;
    }
    if (run.offset == run.count) { (void)invoke(resources, MACRO_END, 0); return; }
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
        if (!invoke(resources, MACRO_SAMPLE, (probe_get16(samples + 2 * sample) & run.mask) != 0)) return;
}

uint16_t probe_macro_command(probe_resources *resources, const probe_packet *request, uint8_t *reply,
                             uint32_t *size, uint64_t now) {
    const uint8_t *data = request->payload;
    if (request->command == CMD_MACRO_INFO) {
        if (request->size) return STATUS_INVALID;
        probe_put32(reply, (uint32_t)(uintptr_t)image);
        probe_put16(reply + 4, MACRO_ABI);
        probe_put16(reply + 6, MACRO_IMAGE_LIMIT);
        memcpy(reply + 8, manifest, sizeof manifest);
        *size = 8 + sizeof manifest;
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
        case CMD_MACRO_COMMIT:
            if (request->size != 4 || probe_get32(data) != received ||
                !probe_macro_validate(staging, received, (uint32_t)(uintptr_t)image)) {
                received = 0;
                return STATUS_INVALID;
            }
            memcpy(image, staging + MACRO_HEADER_SIZE, received - MACRO_HEADER_SIZE);
#ifndef PROBE_MACRO_NATIVE_TEST
            __asm volatile("dsb\n isb" ::: "memory");
#endif
            memcpy(manifest, staging, sizeof manifest);
            received = 0;
            run.state = RUN_NONE;
            return 0;
        case CMD_MACRO_UNLOAD:
            if (request->size) return STATUS_INVALID;
            memset(manifest, 0, sizeof manifest);
            received = 0;
            run.state = RUN_NONE;
            return 0;
        case CMD_MACRO_START: {
            if (!manifest[0]) return STATUS_CONFLICT;
            if (request->size != 27 || memcmp(data + 11, manifest + 32, 16) || data[10] > 15 || !probe_get16(data + 4) ||
                probe_get16(data + 4) > probe_get32(manifest + 56)) return STATUS_INVALID;
            uint8_t settings[10] = {0};
            uint16_t mask = (uint16_t)(1u << data[10]);
            memcpy(settings, data, 6);
            probe_put16(settings + 6, mask);
            uint16_t status = capture(resources, CMD_CAPTURE_START, settings, sizeof settings, NULL, 0);
            if (status) return status;
            if (++run.id == 0) ++run.id;
            memset(&run.context, 0, sizeof run.context);
            run.offset = 0;
            run.count = probe_get16(data + 4);
            run.parameter = probe_get32(data + 6);
            run.mask = mask;
            run.deadline = now + 2000000u;
            run.began = run.pending = false;
            run.state = RUN_ACTIVE;
            probe_put32(reply, run.id);
            *size = 4;
            return 0;
        }
        default: return STATUS_UNSUPPORTED;
    }
}