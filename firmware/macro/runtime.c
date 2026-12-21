#include "macro/runtime.h"
#include "macro/module.h"
#include "analyzer/capture.h"
#include "board/onboard.h"
#include "scheduler/timed_io.h"
#include "scheduler/edge_capture.h"
#ifdef PROBE_BLACKPILL
#include "pico.h"
#endif
#if PROBE_HIL_EXPERIMENTAL
#include "hil/rp2350.h"
#include "hil/module_runtime.h"
#include "hil/devices.h"
#include "hil/stream.h"
#include "diagnostics/internal.h"
#endif
#if PROBE_MACRO_PERSISTENCE
#include "macro/store.h"
#endif
#if PROBE_BENCH_PERSISTENCE
#include "bench/store.h"
#endif
#include <string.h>

enum { RUN_NONE, RUN_ACTIVE, RUN_DONE, RUN_STOPPED, RUN_FAILED, RUN_OVERFLOW, RUN_TIMEOUT, RUN_MISSED };

typedef struct {
    uint8_t image[MACRO_V3_IMAGE_LIMIT + MACRO_V3_DATA_LIMIT];
    uint8_t data[MACRO_V3_DATA_LIMIT];
} macro_v3_memory;
_Static_assert(offsetof(macro_v3_memory, data) == MACRO_V3_DATA_OFFSET, "ABI 3 data address changed");
static _Alignas(32) macro_v3_memory memory;
static uint8_t staging[MODULE_HEADER_LIMIT + MACRO_V3_IMAGE_LIMIT + MACRO_V3_DATA_LIMIT], manifest[MODULE_HEADER_LIMIT];
static size_t received;
static uint32_t motion_identity;
#if PROBE_HIL_EXPERIMENTAL
static probe_hil_rp2350 hil;
// Single writer on the dispatch core. The worker sees only committed routes.
enum { TX_EMPTY, TX_PREPARED, TX_SCHEDULED, TX_COMMITTED, TX_CANCELLED, TX_FAILED };
static struct {
    uint8_t packet[9 + PROBE_HIL_ROUTE_PORT_LIMIT], state, result[32];
    uint32_t token, error;
    uint64_t requested, boundary, tick, at;
} route_tx;
static bool route_pending(void) {
    return route_tx.state == TX_PREPARED || route_tx.state == TX_SCHEDULED;
}
enum { HIL_ERROR_NONE, HIL_ERROR_ACQUIRE, HIL_ERROR_CUTOFF, HIL_ERROR_REVOKED, HIL_ERROR_SAMPLE,
       HIL_ERROR_MODULE, HIL_ERROR_OUTPUT_MASK, HIL_ERROR_DRIVE, HIL_ERROR_CLOCK, HIL_ERROR_OVERRUN, HIL_ERROR_TIMEOUT };
#endif
static struct {
    macro_context context;
    uint64_t deadline;
    uint32_t id, parameter, message, offset, count, mask;
    uint32_t late, rejected, pulses;
    macro_v3_context v3_context;
    uint32_t parameters[MACRO_V3_FIELD_LIMIT], results[MACRO_V3_FIELD_LIMIT];
    uint8_t pins[MODULE_ENDPOINT_LIMIT];
    uint32_t levels;
#if PROBE_HIL_EXPERIMENTAL
    probe_hil_route route;
    uint32_t hil_inputs, hil_outputs;
    uint32_t route_generation;
    uint64_t hil_next, hil_last, hil_max_latency, hil_time_offset;
    uint32_t hil_period, hil_overruns;
    uint8_t hil_error;
    bool hil, hil_owned, hil_initialized, hil_release_failed;
#endif
    uint8_t state, pulse_reply, known;
    bool began, pending, timed, reply_pending, v3, edges, pulse_allowed;
} run;

#ifdef PROBE_MACRO_NATIVE_TEST
uint32_t probe_macro_test_call(const uint8_t *entry, macro_context *context, const macro_event *event);
uint32_t probe_macro_v3_test_call(const uint8_t *entry, macro_v3_context *context, const macro_event *event);
#endif

static const uint8_t *v3_field(bool result, uint32_t index) {
    return manifest + MACRO_V3_FIXED_HEADER + manifest[52] * MACRO_V3_ENDPOINT_BYTES +
           ((result ? manifest[53] : 0) + index) * MACRO_V3_FIELD_BYTES;
}

static bool v3_in_range(const uint8_t *field, uint32_t value) {
    uint32_t low = probe_get32(field + 20), high = probe_get32(field + 24);
    return probe_get32(field + 16) == MACRO_V3_U32 ? value >= low && value <= high :
           (int32_t)value >= (int32_t)low && (int32_t)value <= (int32_t)high;
}

static bool v3_parameter(macro_v3_context *context, uint32_t index, uint32_t *value) {
    if (context != &run.v3_context || !run.v3 || !probe_macro_active() || !value || index >= manifest[53]) return false;
    *value = run.parameters[index];
    return true;
}

static bool v3_result(macro_v3_context *context, uint32_t index, uint32_t value) {
    if (context != &run.v3_context || !run.v3 || !probe_macro_active() || index >= manifest[54] ||
        !v3_in_range(v3_field(true, index), value)) return false;
    run.results[index] = value;
    return true;
}

static bool v3_level(macro_v3_context *context, uint32_t endpoint, bool *value) {
    if (context != &run.v3_context || !run.v3 || !probe_macro_active() || !value || !endpoint || endpoint > manifest[52]) return false;
    if ((run.edges || run.timed) && !(run.known & (1u << (endpoint - 1)))) return false;
    *value = (run.levels & (1u << run.pins[endpoint - 1])) != 0;
    return true;
}

#if PROBE_HIL_EXPERIMENTAL
static bool v3_output(macro_v3_context *context, uint32_t endpoint, bool value) {
    if (context != &run.v3_context || !run.hil_owned || !endpoint || endpoint > manifest[52]) return false;
    uint32_t mask = UINT32_C(1) << run.pins[endpoint - 1];
    if (!(run.hil_outputs & mask)) return false;
    if (value) run.levels |= mask;
    else run.levels &= (uint16_t)~mask;
    return true;
}
#endif

static uint32_t v3_pulse(macro_v3_context *context, uint32_t endpoint, uint32_t at, uint32_t width, uint32_t level) {
#if defined(PROBE_MACRO_V3_TIMED_OFFLINE_TEST) && PROBE_PROFILE_CONNECTED && !PROBE_RUNTIME_PINOUT
    if (context != &run.v3_context || !run.v3 || !probe_macro_active() || !run.timed || !run.pulse_allowed || endpoint != 2)
        return MACRO_PULSE_DENIED;
    uint32_t status = probe_timed_io_pulse(at, width, level);
    if (status == MACRO_PULSE_LATE) ++run.late;
    else if (status != MACRO_PULSE_QUEUED) ++run.rejected;
    return status;
#else
    (void)context; (void)endpoint; (void)at; (void)width; (void)level;
    return MACRO_PULSE_DENIED;
#endif
}

static const macro_v3_services v3_services = {1, sizeof(macro_v3_services), MACRO_V3_CAPTURE | MACRO_V3_EDGES
#if defined(PROBE_MACRO_V3_TIMED_OFFLINE_TEST) && PROBE_PROFILE_CONNECTED && !PROBE_RUNTIME_PINOUT
                                              | MACRO_V3_TIMED
#endif
                                              , v3_parameter, v3_result, v3_level, v3_pulse, NULL};
#if PROBE_HIL_EXPERIMENTAL
static const macro_v3_services v3_hil_services = {1, sizeof(macro_v3_services), MACRO_V3_HIL,
    v3_parameter, v3_result, v3_level, v3_pulse, v3_output};
#endif

static void init_v3(const uint8_t *pins, uint32_t pin_count, const uint32_t *parameters, uint32_t parameter_count,
                    const macro_v3_services *services) {
    run.v3 = true;
    run.levels = 0;
    run.known = 0;
    memcpy(run.pins, pins, pin_count);
    if (parameter_count) memcpy(run.parameters, parameters, parameter_count * sizeof parameters[0]);
    for (uint32_t index = 0; index < manifest[54]; ++index)
        run.results[index] = probe_get32(v3_field(true, index) + 20);
    uint32_t initial = probe_get32(manifest + 40), total = probe_get32(manifest + 44);
    memset(memory.data, 0, total);
    memcpy(memory.data, memory.image + probe_get32(manifest + 32), initial);
    run.v3_context = (macro_v3_context){services, memory.data, total};
}

static uint32_t call_v3(const macro_event *event) {
    const uint8_t *entry = memory.image + probe_get32(manifest + 36);
#ifdef PROBE_MACRO_NATIVE_TEST
    return probe_macro_v3_test_call(entry, &run.v3_context, event);
#else
    return ((macro_v3_entry)((uintptr_t)entry | 1u))(&run.v3_context, event);
#endif
}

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
#if PROBE_HIL_EXPERIMENTAL
    run.hil_owned = false;
#endif
}

bool probe_macro_active(void) {
#if PROBE_HIL_EXPERIMENTAL
    if (run.hil_owned) return true;
#endif
    return run.state == RUN_ACTIVE;
}

#if PROBE_HIL_EXPERIMENTAL
static bool is_module(void) { return probe_get16(manifest + 4) == 4; }

#ifndef PROBE_MACRO_NATIVE_TEST
#include "pico.h"
static uint32_t __not_in_flash_func(worker_entry)(uint32_t phase) {
    uintptr_t entry = (uintptr_t)(memory.image + probe_get32(manifest + 36)) | 1u;
    return ((uint32_t (*)(module_context *, uint32_t))entry)(&instance.context, phase);
}
#endif

#ifdef PROBE_BLACKPILL
uint32_t __not_in_flash_func(module_invoke)(uint32_t phase) {
#else
uint32_t module_invoke(uint32_t phase) {
#endif
#ifdef PROBE_MACRO_NATIVE_TEST
    extern uint32_t probe_module_test_call(module_context *, uint32_t);
    return probe_module_test_call(&instance.context, phase);
#else
    return probe_worker_call(worker_entry, phase);
#endif
}

bool probe_macro_hil_active(void) { return run.hil_owned; }

#ifdef PROBE_BLACKPILL
bool __not_in_flash_func(probe_macro_hil_imminent)(uint64_t now) {
#else
bool probe_macro_hil_imminent(uint64_t now) {
#endif
    if (!run.hil_owned || run.state != RUN_ACTIVE || !run.hil_period) return false;
    uint32_t lead = run.hil_period > 60u ? 30u : (run.hil_period >> 1);
    return now + lead >= run.hil_next;
}

static bool probe_macro_hil_route_build(const uint8_t *pins, uint32_t pin_count, probe_hil_route *route) {
    if (!pins || !route || pin_count != manifest[52]) return false;
    *route = (probe_hil_route){0};
    for (uint32_t index = 0; index < pin_count; ++index) {
        uint32_t kind = probe_get32(manifest + MACRO_V3_FIXED_HEADER + index * MACRO_V3_ENDPOINT_BYTES + 16);
        probe_hil_port_direction direction;
        if (kind == MACRO_V3_CAPTURE) direction = PROBE_HIL_PORT_INPUT;
        else if (kind == MACRO_V3_TIMED) direction = PROBE_HIL_PORT_OUTPUT;
        else return false;
        if (!probe_hil_route_bind(route, (probe_module_port_id)index, (probe_gpio_id)pins[index], direction))
            return false;
    }
    return true;
}

static void probe_macro_hil_put64(uint8_t *out, uint64_t value) {
    probe_put32(out, (uint32_t)value);
    probe_put32(out + 4, (uint32_t)(value >> 32));
}

static uint16_t probe_macro_hil_prepare(const uint8_t *pins, uint32_t pin_count, const uint32_t *parameters,
                                 uint32_t parameter_count, uint32_t manifest_crc, uint32_t *inputs, uint32_t *outputs) {
    if (probe_macro_active() || received) return STATUS_CONFLICT;
    if (!manifest[0] || probe_get16(manifest + 4) < MACRO_V3_ABI || probe_get16(manifest + 6) != MACRO_V3_HIL)
        return STATUS_UNSUPPORTED;
    if (!pins || !inputs || !outputs || pin_count != manifest[52] || parameter_count != manifest[53] ||
        (parameter_count && !parameters)) return STATUS_INVALID;
    uint32_t header = probe_get32(manifest + 60);
    if (manifest_crc != probe_crc32(manifest, header)) return STATUS_CONFLICT;
    probe_hil_route route;
    if (!probe_macro_hil_route_build(pins, pin_count, &route)) return STATUS_INVALID;
    if (route.claimed_gpios & ~PROBE_BOARD_DATA_GPIO_MASK) return STATUS_DENIED;
    for (uint32_t index = 0; index < parameter_count; ++index)
        if (!v3_in_range(v3_field(false, index), parameters[index])) return STATUS_INVALID;
    run.edges = run.timed = run.began = false;
    run.offset = 0;
    run.route = route;
    run.hil_inputs = route.input_gpios;
    run.hil_outputs = route.output_gpios;
    init_v3(pins, pin_count, parameters, parameter_count, &v3_hil_services);
    run.hil_owned = true;
    *inputs = route.input_gpios;
    *outputs = route.output_gpios;
    return 0;
}

static bool probe_macro_hil_update(uint32_t inputs, uint32_t timestamp_us, uint32_t *outputs) {
    if (!run.hil_owned || !outputs || (inputs & ~run.hil_inputs)) return false;
    run.levels = (run.levels & run.hil_outputs) | inputs;
    macro_event event = {.kind = MACRO_BEGIN, .sample_index = run.offset, .timestamp_us = timestamp_us};
    if ((!run.began && call_v3(&event) != MACRO_CONTINUE) ||
        (event.kind = MACRO_HIL_UPDATE, call_v3(&event) != MACRO_CONTINUE)) return false;
    run.began = true;
    *outputs = run.levels & run.hil_outputs;
    return true;
}

static void probe_macro_hil_release(void) {
    run.hil_owned = false;
}
#endif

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
    const uint8_t *entry = memory.image + probe_get32(manifest + 52);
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
#if PROBE_HIL_EXPERIMENTAL
    if (run.hil) {
        if (route_pending()) route_tx.state = TX_CANCELLED;
        if (is_module()) {
            // Inhibit physical outputs before running trusted teardown code.
            if (instance.initialized) (void)probe_hil_rp2350_arm(&hil, 0);
            module_cleanup();
#if PROBE_BLACKPILL
            module_stream_stop(resources);
            module_devices_stop(resources);
#endif
        }
        run.hil_release_failed = run.hil_initialized && !probe_hil_rp2350_release(&hil);
        if (!run.hil_release_failed) probe_macro_hil_release();
        run.pending = false;
        run.state = result;
        return;
    }
#endif
    if (run.edges) probe_edge_capture_stop();
    else {
#if PROBE_PROFILE_CONNECTED
    if (run.timed) probe_timed_io_stop();
    else
#endif
        probe_capture_cancel_finite(resources);
    }
    run.pending = false;
    run.state = result;
}

void probe_macro_cancel(probe_resources *resources) {
    received = 0;
    if (run.state == RUN_ACTIVE) finish(resources, RUN_STOPPED);
#if PROBE_HIL_EXPERIMENTAL
    else if (run.hil && run.hil_owned) finish(resources, run.state);
#endif
}

#if PROBE_HIL_EXPERIMENTAL
static bool hil_time(uint64_t *now) {
    *now = probe_hil_rp2350_now();
    if (*now < run.hil_last) return false;
    run.hil_last = *now;
    return true;
}

static void hil_fail(probe_resources *resources, uint8_t state, uint8_t error) {
    run.hil_error = error;
    finish(resources, state);
}

static bool probe_macro_hil_activate_route(const probe_hil_route *route, uint64_t cutoff, uint32_t *inputs) {
    probe_session *session = hil.session;
    const probe_gpio_io *io = hil.io;
    if (!probe_hil_rp2350_init(&hil, session, io) ||
        !probe_hil_rp2350_acquire(&hil, route->input_gpios, route->output_gpios) ||
        !probe_hil_rp2350_arm(&hil, cutoff) || !probe_hil_rp2350_valid(&hil) ||
        !probe_hil_rp2350_sample(&hil, inputs)) return false;
    return probe_hil_rp2350_valid(&hil);
}

static uint32_t probe_macro_hil_output_levels(const probe_hil_route *route) {
    uint32_t levels = 0;
    for (uint32_t port = 0; port < route->port_count; ++port)
        if (instance.context.outputs & (UINT32_C(1) << port))
            levels |= UINT32_C(1) << route->endpoint_gpio[port];
    return levels;
}

static bool probe_macro_hil_advance_simulation(uint64_t gap) {
    if (UINT64_MAX - run.hil_time_offset < gap ||
        (instance.duration_end && UINT64_MAX - instance.duration_end < gap)) return false;
    run.hil_time_offset += gap;
    if (instance.duration_end) instance.duration_end += gap;
    return true;
}

static bool probe_macro_hil_shift_schedule(uint64_t gap) {
    if (UINT64_MAX - run.hil_next < gap) return false;
    uint64_t next = run.hil_next + gap;
    uint64_t deadline = hil.session->deadline_us;
    if (instance.duration_end) {
        if (UINT64_MAX - instance.duration_end < gap) return false;
        uint64_t duration_end = instance.duration_end + gap;
        if (duration_end < deadline) deadline = duration_end;
    }
    if (next >= deadline) return false;
    uint64_t cutoff = UINT64_MAX - next < run.hil_period ? deadline : next + run.hil_period;
    if (cutoff > deadline) cutoff = deadline;
    if (cutoff <= probe_hil_rp2350_now() || !probe_hil_rp2350_arm(&hil, cutoff)) return false;
    run.hil_next = next;
    run.deadline = deadline;
    return true;
}

static uint16_t probe_macro_hil_rebind(probe_resources *resources, const uint8_t *data, uint32_t size,
                                       uint8_t *reply, uint32_t *reply_size) {
    if (!data || size < 9) return STATUS_INVALID;
    if (!is_module() || !run.hil || !run.hil_owned || run.state != RUN_ACTIVE || probe_get32(data) != run.id)
        return STATUS_CONFLICT;
    if ((manifest[55] >> 4) && (manifest[55] & 2)) return STATUS_UNSUPPORTED;
    uint32_t count = data[8];
    if (count != manifest[52] || size != 9u + count) return STATUS_INVALID;
    if (probe_get32(data + 4) != run.route_generation) return STATUS_CONFLICT;

    probe_hil_route candidate;
    if (!probe_macro_hil_route_build(data + 9, count, &candidate)) return STATUS_INVALID;
    if (candidate.claimed_gpios & ~PROBE_BOARD_DATA_GPIO_MASK) return STATUS_DENIED;
    bool unchanged = true;
    for (uint32_t port = 0; port < count; ++port)
        unchanged &= candidate.endpoint_gpio[port] == run.route.endpoint_gpio[port];
    if (unchanged) {
        probe_put32(reply, 1);
        probe_put32(reply + 4, run.route_generation);
        probe_macro_hil_put64(reply + 8, 0);
        probe_macro_hil_put64(reply + 16, 0);
        probe_macro_hil_put64(reply + 24, 0);
        *reply_size = 32;
        return 0;
    }
    if (run.route_generation == UINT32_MAX) return STATUS_CONFLICT;

    uint64_t current;
    if (!hil_time(&current) || current >= run.hil_next || current >= run.deadline ||
        !probe_hil_rp2350_valid(&hil) || UINT64_MAX - run.hil_next < run.hil_period) return STATUS_DENIED;
    uint64_t cutoff = run.hil_next + run.hil_period;
    if (cutoff > run.deadline) cutoff = run.deadline;
    if (cutoff <= current) return STATUS_DENIED;

    // The sample schedule freezes here, including driver teardown.
    // The independent hardware cutoff and session deadline keep running.
    uint64_t suspended_at = current;
    probe_hil_route previous = run.route;
    bool moving_capture = instance.capturing;
    if (moving_capture) {
        uint8_t state = module_capture_service();
        if (state != EDGE_CAPTURE_EMPTY) {
            hil_fail(resources, RUN_FAILED, HIL_ERROR_SAMPLE);
            return STATUS_DENIED;
        }
        if (instance.context.edge_count) return STATUS_CONFLICT;
        instance.capture_offset += current - instance.capture_epoch;
        probe_edge_capture_stop();
        instance.capturing = false;
    }
#if PROBE_BLACKPILL
    module_device_checkpoint devices_point = {0};
    bool moving_devices = manifest[55] >> 4;
    if (moving_devices) {
        if (!module_devices_quiesce(&devices_point)) return STATUS_CONFLICT;
        module_devices_stop(resources);
    }
    module_stream_checkpoint point = {0};
    bool moving_stream = manifest[55] & 4;
    if (moving_stream) {
        if (!hil.streaming || !module_stream_idle(&point)) return STATUS_CONFLICT;
        module_stream_stop(resources);
    }
#else
    if (manifest[55] & 0xf4) return STATUS_UNSUPPORTED;
#endif
    if (!probe_hil_rp2350_release(&hil)) {
        hil_fail(resources, RUN_FAILED, HIL_ERROR_ACQUIRE);
        return STATUS_DENIED;
    }
    uint64_t released_at;
    if (!hil_time(&released_at) || released_at >= cutoff) {
        hil_fail(resources, RUN_FAILED, HIL_ERROR_CLOCK);
        return STATUS_DENIED;
    }

    uint32_t candidate_inputs = 0;
    uint64_t activated_at = 0;
    uint32_t output_levels = probe_macro_hil_output_levels(&candidate);
    bool ready = probe_macro_hil_activate_route(&candidate, cutoff, &candidate_inputs) &&
                 (!moving_capture || !module_capture_start(hil.session, manifest, &candidate)) &&
                 probe_hil_rp2350_valid(&hil) &&
#if PROBE_BLACKPILL
                 (!moving_devices || module_devices_resume(hil.session, manifest, &candidate, &devices_point)) &&
                 (!moving_stream || module_stream_resume(hil.session, manifest, &candidate, &point)) &&
#endif
                 probe_hil_rp2350_publish(&hil, output_levels) &&
                 module_rebind_baseline(manifest, &candidate, candidate_inputs) &&
                 hil_time(&activated_at) && activated_at < cutoff &&
                 probe_hil_rp2350_valid(&hil);
    uint64_t pause_us = 0;
    if (ready) {
        ready = activated_at >= released_at;
        if (ready) {
            pause_us = activated_at - suspended_at;
            ready = UINT64_MAX - run.hil_time_offset >= pause_us &&
                    (!instance.duration_end || UINT64_MAX - instance.duration_end >= pause_us);
        }
        if (ready) ready = probe_macro_hil_shift_schedule(pause_us);
    }
    if (!ready) {
        if (instance.capturing) {
            probe_edge_capture_stop();
            instance.capturing = false;
        }
#if PROBE_BLACKPILL
        if (moving_devices) module_devices_stop(resources);
        if (moving_stream) module_stream_stop(resources);
#endif
        if (!probe_hil_rp2350_release(&hil)) {
            hil_fail(resources, RUN_FAILED, HIL_ERROR_ACQUIRE);
            return STATUS_DENIED;
        }
        uint32_t previous_inputs = 0;
        if (!probe_macro_hil_activate_route(&previous, cutoff, &previous_inputs) ||
            (moving_capture && module_capture_start(hil.session, manifest, &previous)) ||
            !probe_hil_rp2350_valid(&hil) ||
#if PROBE_BLACKPILL
            (moving_stream && !module_stream_resume(hil.session, manifest, &previous, &point)) ||
#endif
            !probe_hil_rp2350_publish(&hil, probe_macro_hil_output_levels(&previous)) ||
            !module_rebind_baseline(manifest, &previous, previous_inputs) ||
            !hil_time(&current) || current >= cutoff ||
            !probe_hil_rp2350_valid(&hil)) {
            hil_fail(resources, RUN_FAILED, HIL_ERROR_ACQUIRE);
            return STATUS_DENIED;
        }
        if (current < released_at || !probe_macro_hil_shift_schedule(current - suspended_at) ||
            !probe_macro_hil_advance_simulation(current - suspended_at)) {
            hil_fail(resources, RUN_FAILED, HIL_ERROR_CLOCK);
            return STATUS_DENIED;
        }
        instance.context.route_events |= MODULE_INPUT_GAP | MODULE_ROUTE_ROLLBACK;
        return STATUS_DENIED;
    }

    if (!probe_macro_hil_advance_simulation(pause_us)) {
        hil_fail(resources, RUN_FAILED, HIL_ERROR_CLOCK);
        return STATUS_DENIED;
    }
    run.route = candidate;
    run.hil_inputs = candidate.input_gpios;
    run.hil_outputs = candidate.output_gpios;
    memcpy(run.pins, data + 9, count);
    run.levels = output_levels | (candidate_inputs & candidate.input_gpios);
    instance.context.route_revision = ++run.route_generation;
    instance.context.route_events |= MODULE_INPUT_GAP | MODULE_ROUTE_CHANGED;
    probe_put32(reply, 1);
    probe_put32(reply + 4, run.route_generation);
    probe_macro_hil_put64(reply + 8, released_at);
    probe_macro_hil_put64(reply + 16, activated_at);
    probe_macro_hil_put64(reply + 24, activated_at - released_at);
    *reply_size = 32;
    return 0;
}

static void route_apply(probe_resources *resources, uint64_t now) {
    route_tx.boundary = now;
    uint32_t size = 0;
    route_tx.error = probe_macro_hil_rebind(resources, route_tx.packet, 9u + route_tx.packet[8],
                                             route_tx.result, &size);
    route_tx.state = route_tx.error ? TX_FAILED : TX_COMMITTED;
}

static uint16_t route_transaction(probe_resources *resources, const probe_packet *request,
                                  uint8_t *reply, uint32_t *size) {
    const uint8_t *p = request->payload;
    if (request->size < 9 || !is_module() || !run.hil || probe_get32(p) != run.id) return STATUS_CONFLICT;
    uint64_t now;
    if (!hil_time(&now)) return STATUS_DENIED;
    if (request->command == CMD_MODULE_ROUTE_PREPARE) {
        uint32_t n = p[8];
        if (n != manifest[52] || n > PROBE_HIL_ROUTE_PORT_LIMIT || request->size != 10 + n ||
            p[9+n] != 1) return STATUS_INVALID;
        if (run.state != RUN_ACTIVE || !run.hil_owned || route_pending() ||
            probe_get32(p+4) != run.route_generation || run.route_generation == UINT32_MAX ||
            route_tx.token == UINT32_MAX) return STATUS_CONFLICT;
        if ((manifest[55] >> 4) && (manifest[55] & 2)) return STATUS_UNSUPPORTED;
        probe_hil_route candidate;
        if (!probe_macro_hil_route_build(p+9, n, &candidate)) return STATUS_INVALID;
        if ((candidate.claimed_gpios & ~PROBE_BOARD_DATA_GPIO_MASK) ||
            !probe_hil_rp2350_valid(&hil)) return STATUS_DENIED;
        uint32_t token = route_tx.token + 1;
        memset(&route_tx, 0, sizeof route_tx);
        route_tx.token = token;
        route_tx.requested = now;
        memcpy(route_tx.packet, p, 9+n);
        route_tx.state = TX_PREPARED;
    } else {
        if (request->size != 26 || p[9] != 1 || p[8] > 2) return STATUS_INVALID;
        if (!route_tx.token || ((p[8] || probe_get32(p+4)) && probe_get32(p+4) != route_tx.token))
            return STATUS_CONFLICT;
        if (p[8] == 1) {
            if (route_tx.state != TX_PREPARED || run.state != RUN_ACTIVE) return STATUS_CONFLICT;
            uint64_t tick = probe_get32(p+10) | ((uint64_t)probe_get32(p+14) << 32);
            uint64_t at = probe_get32(p+18) | ((uint64_t)probe_get32(p+22) << 32);
            if ((tick && at) || (tick && tick < instance.context.tick) ||
                (at && (at <= now || at >= run.deadline))) return STATUS_INVALID;
            route_tx.tick = tick;
            route_tx.at = at;
            route_tx.state = TX_SCHEDULED;
            if (!at && (!tick || tick == instance.context.tick)) route_apply(resources, now);
        } else if (p[8] == 2) {
            if (!route_pending()) return STATUS_CONFLICT;
            route_tx.state = TX_CANCELLED;
        }
    }
    probe_put32(reply, route_tx.token);
    probe_put32(reply+4, route_tx.state);
    probe_put32(reply+8, route_tx.error);
    probe_put32(reply+12, probe_get32(route_tx.packet+4));
    probe_macro_hil_put64(reply+16, route_tx.requested);
    probe_macro_hil_put64(reply+24, route_tx.boundary);
    memcpy(reply+32, route_tx.result, 32);
    *size = 64;
    return 0;
}

#ifdef PROBE_BLACKPILL
static void __not_in_flash_func(service_hil)(probe_resources *resources) {
#else
static void service_hil(probe_resources *resources) {
#endif
    if (run.state != RUN_ACTIVE) {
        if (run.hil_owned) finish(resources, run.state);
        return;
    }
    uint64_t now;
    if (!hil_time(&now)) { hil_fail(resources, RUN_FAILED, HIL_ERROR_CLOCK); return; }
    if (is_module()) {
        uint64_t previous_deadline = run.deadline;
        run.deadline = hil.session->deadline_us;
        if (instance.duration_end && instance.duration_end <= now && now < run.deadline) {
            finish(resources, RUN_DONE);
            return;
        }
        if (instance.duration_end && instance.duration_end < run.deadline) run.deadline = instance.duration_end;
        if (run.deadline > previous_deadline && hil.cutoff == previous_deadline && now < run.hil_next) {
            uint64_t bound = run.hil_next >= run.deadline || run.deadline - run.hil_next < run.hil_period ?
                run.deadline : run.hil_next + run.hil_period;
            if (!probe_hil_rp2350_arm(&hil, bound)) { hil_fail(resources, RUN_FAILED, HIL_ERROR_CUTOFF); return; }
        }
    }
    if (now >= run.deadline) { hil_fail(resources, RUN_TIMEOUT, HIL_ERROR_TIMEOUT); return; }
#if PROBE_BLACKPILL
    if (is_module() && instance.context.device_count) module_devices_poll();
#endif
    if (is_module() && instance.capturing) {
        uint8_t capture_state = module_capture_service();
        if (capture_state != EDGE_CAPTURE_EMPTY) {
            hil_fail(resources, capture_state == EDGE_CAPTURE_OVERFLOW ? RUN_OVERFLOW : RUN_FAILED, HIL_ERROR_SAMPLE);
            return;
        }
    }
    if (route_tx.state == TX_SCHEDULED && route_tx.at && now >= route_tx.at && now < run.hil_next) {
        route_apply(resources, now);
        return;
    }
    if (now < run.hil_next) {
        if (!probe_hil_rp2350_valid(&hil)) {
            uint64_t ended = probe_hil_rp2350_now();
            if (is_module() && instance.duration_end && hil.cutoff == instance.duration_end &&
                ended >= instance.duration_end && ended < hil.session->deadline_us && !hil.session->stopped) {
                finish(resources, RUN_DONE);
            } else hil_fail(resources, RUN_FAILED, HIL_ERROR_REVOKED);
        }
        return;
    }
    // Anchor the Module grid at first dispatch. The START reply and USB
    // service consume time before the worker can run. The acquisition
    // cutoff above still applies until the first successful rearm.
    bool starting_stream = is_module() && (manifest[55] & 4) && !instance.initialized;
    if (is_module() && !instance.initialized) {
        if (UINT64_MAX - now < run.hil_period) {
            hil_fail(resources, RUN_FAILED, HIL_ERROR_CLOCK);
            return;
        }
        run.hil_next = now;
    }
    if (now - run.hil_next >= run.hil_period || UINT64_MAX - run.hil_next < run.hil_period) {
        if (run.hil_overruns != UINT32_MAX) ++run.hil_overruns;
        hil_fail(resources, RUN_MISSED, HIL_ERROR_OVERRUN);
        return;
    }
    if (is_module() && instance.duration_end && now < hil.session->deadline_us &&
        (now >= instance.duration_end || instance.duration_end - now < run.hil_period)) {
        finish(resources, RUN_DONE);
        return;
    }
    uint64_t cutoff = starting_stream ? hil.cutoff : run.hil_next + run.hil_period;
    if (cutoff > run.deadline) cutoff = run.deadline;
    if (!probe_hil_rp2350_valid(&hil)) { hil_fail(resources, RUN_FAILED, HIL_ERROR_REVOKED); return; }
    if (hil.cutoff != cutoff && !probe_hil_rp2350_arm(&hil, cutoff)) { hil_fail(resources, RUN_FAILED, HIL_ERROR_CUTOFF); return; }
    uint32_t inputs, outputs = 0;
    if (!probe_hil_rp2350_sample(&hil, &inputs)) { hil_fail(resources, RUN_FAILED, HIL_ERROR_SAMPLE); return; }
    if (!hil_time(&now)) { hil_fail(resources, RUN_FAILED, HIL_ERROR_CLOCK); return; }
#if PROBE_BLACKPILL
    if (module_stream_active() && !module_stream_poll()) {
        hil_fail(resources, RUN_OVERFLOW, HIL_ERROR_SAMPLE);
        return;
    }
#endif
    uint64_t module_now = now, module_scheduled = run.hil_next;
    if (is_module()) {
        if (run.hil_time_offset > module_now || run.hil_time_offset > module_scheduled) {
            hil_fail(resources, RUN_FAILED, HIL_ERROR_CLOCK);
            return;
        }
        module_now -= run.hil_time_offset;
        module_scheduled -= run.hil_time_offset;
    }
    bool updated = is_module() ?
        module_update(manifest, &run.route, inputs & run.hil_inputs, &outputs, module_now, module_scheduled, now, run.pending, run.message) :
        probe_macro_hil_update(inputs & run.hil_inputs, (uint32_t)now, &outputs);
#if PROBE_BLACKPILL
    if (updated && is_module() && instance.context.device_count) updated = module_devices_submit();
#endif
    run.pending = false;
    if (!updated) {
        hil_fail(resources, RUN_FAILED, HIL_ERROR_MODULE); return;
    }
    if (outputs & ~run.hil_outputs) { hil_fail(resources, RUN_FAILED, HIL_ERROR_OUTPUT_MASK); return; }
    if (!hil_time(&now)) { hil_fail(resources, RUN_FAILED, HIL_ERROR_CLOCK); return; }
    if (now >= cutoff) {
        if (run.hil_overruns != UINT32_MAX) ++run.hil_overruns;
        hil_fail(resources, now >= run.deadline ? RUN_TIMEOUT : RUN_MISSED,
                 now >= run.deadline ? HIL_ERROR_TIMEOUT : HIL_ERROR_OVERRUN);
        return;
    }
    if (!probe_hil_rp2350_publish(&hil, outputs)) { hil_fail(resources, RUN_FAILED, HIL_ERROR_DRIVE); return; }
    if (!hil_time(&now)) { hil_fail(resources, RUN_FAILED, HIL_ERROR_CLOCK); return; }
    if (now >= cutoff) {
        if (run.hil_overruns != UINT32_MAX) ++run.hil_overruns;
        hil_fail(resources, now >= run.deadline ? RUN_TIMEOUT : RUN_MISSED,
                 now >= run.deadline ? HIL_ERROR_TIMEOUT : HIL_ERROR_OVERRUN);
        return;
    }
    // Initialization and mux setup ran against the acquisition alarm.
    // Once routed, budget every subsequent interval from this timestamp.
    if (starting_stream) run.hil_next = now;
    uint64_t latency = now - run.hil_next;
    uint64_t next = run.hil_next + run.hil_period;
    uint64_t next_cutoff = next >= run.deadline || run.deadline - next < run.hil_period ?
        run.deadline : next + run.hil_period;
    if (!probe_hil_rp2350_arm(&hil, next_cutoff)) { hil_fail(resources, RUN_FAILED, HIL_ERROR_CUTOFF); return; }
    if (latency > run.hil_max_latency) run.hil_max_latency = latency;
    if (run.offset != UINT32_MAX) ++run.offset;
    run.hil_next = next;
    if (is_module() && instance.done) finish(resources, RUN_DONE);
    else if (route_tx.state == TX_SCHEDULED &&
             (route_tx.at ? now >= route_tx.at : instance.context.tick == route_tx.tick))
        route_apply(resources, now);
}
#endif

static bool invoke_v3(probe_resources *resources, uint32_t kind, uint32_t endpoint, uint32_t value, uint32_t timestamp) {
    macro_event event = {kind, endpoint, run.offset, value, 0, timestamp};
#if PROBE_PROFILE_CONNECTED
    const uint32_t run_id = run.id;
    if (run.timed && !probe_timed_io_callback_begin()) {
        finish(resources, RUN_TIMEOUT);
        return false;
    }
#endif
    run.pulse_allowed = run.timed && (kind == MACRO_EDGE || kind == MACRO_MESSAGE);
    uint32_t action = call_v3(&event);
    run.pulse_allowed = false;
#if PROBE_PROFILE_CONNECTED
    if (run.id != run_id || !probe_macro_active()) return false;
    if (run.timed && !probe_timed_io_callback_end()) {
        finish(resources, RUN_TIMEOUT);
        return false;
    }
#endif
    if (action != MACRO_CONTINUE || kind == MACRO_END) {
        finish(resources, action <= MACRO_FINISH ? RUN_DONE : RUN_FAILED);
        return false;
    }
    return true;
}

static bool invoke(probe_resources *resources, uint32_t kind, uint32_t value, uint32_t timestamp) {
    if (run.v3) {
        uint32_t endpoint = kind == MACRO_EDGE ? 1u : kind == MACRO_OUTPUT_DONE ? 2u : 0u;
        if (kind == MACRO_EDGE) {
            run.known |= 1u;
            if (value) run.levels |= (uint16_t)(1u << run.pins[0]);
            else run.levels &= (uint16_t)~(1u << run.pins[0]);
        }
        bool continuing = invoke_v3(resources, kind, endpoint, value, timestamp);
        if (kind == MACRO_EDGE) ++run.offset;
        return continuing;
    }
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
    const uint8_t *entry = memory.image + probe_get32(manifest + 52);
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

#ifdef PROBE_BLACKPILL
void __not_in_flash_func(probe_macro_service)(probe_resources *resources, uint64_t now) {
#else
void probe_macro_service(probe_resources *resources, uint64_t now) {
#endif
#if PROBE_HIL_EXPERIMENTAL
    if (run.hil) {
        service_hil(resources);
        return;
    }
#endif
    if (run.state != RUN_ACTIVE) return;
    if (now >= run.deadline) { finish(resources, RUN_TIMEOUT); return; }
#if PROBE_PROFILE_CONNECTED
    if (run.timed) { service_timed(resources); return; }
#endif
    if (run.edges) {
        if (!run.began) {
            run.began = true;
            if (!invoke_v3(resources, MACRO_BEGIN, 0, 0, 0)) return;
        }
        if (run.pending) {
            run.pending = false;
            if (!invoke_v3(resources, MACRO_MESSAGE, 0, run.message, 0)) return;
        }
        for (unsigned index = 0; index < 16; ++index) {
            uint32_t endpoint, level, timestamp;
            uint8_t status = probe_edge_capture_next(&endpoint, &level, &timestamp);
            if (status == EDGE_CAPTURE_OVERFLOW) { finish(resources, RUN_OVERFLOW); return; }
            if (status == EDGE_CAPTURE_EXPIRED) { finish(resources, RUN_TIMEOUT); return; }
            if (run.offset == run.count) { (void)invoke_v3(resources, MACRO_END, 0, 0, 0); return; }
            if (status == EDGE_CAPTURE_EMPTY) return;
            uint32_t mask = UINT32_C(1) << run.pins[endpoint - 1];
            run.known |= (uint8_t)(1u << (endpoint - 1));
            if (level) run.levels |= (uint16_t)mask;
            else run.levels &= (uint16_t)~mask;
            bool continuing = invoke_v3(resources, status == EDGE_CAPTURE_INITIAL ? MACRO_SAMPLE : MACRO_EDGE,
                                        endpoint, level, timestamp);
            if (status == EDGE_CAPTURE_EDGE) ++run.offset;
            if (!continuing) return;
        }
        return;
    }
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
    uint8_t range[4], samples[64];
    bool wide = run.mask >> PINOUT_LEGACY_CHANNELS;
    uint16_t count = (uint16_t)(run.count - run.offset);
    if (count > 16) count = 16;
    probe_put16(range, (uint16_t)run.offset);
    probe_put16(range + 2, count);
    if (capture(resources, CMD_CAPTURE_READ, range, sizeof range, samples, sizeof samples)) {
        finish(resources, RUN_FAILED);
        return;
    }
    for (uint16_t sample = 0; sample < count; ++sample) {
        uint32_t levels = wide ? probe_get32(samples + 4 * sample) : probe_get16(samples + 2 * sample);
        if (run.v3) {
            run.levels = levels;
            for (uint32_t endpoint = 1; endpoint <= manifest[52]; ++endpoint)
                if (!invoke_v3(resources, MACRO_SAMPLE, endpoint, (levels & (1u << run.pins[endpoint - 1])) != 0, 0)) return;
            ++run.offset;
        } else if (!invoke(resources, MACRO_SAMPLE, (levels & run.mask) != 0, 0)) return;
    }
}

static void begin_run(uint32_t count, uint32_t parameter, uint64_t deadline, bool timed, uint8_t *reply, uint32_t *size) {
    if (++run.id == 0) ++run.id;
    memset(&run.context, 0, sizeof run.context);
    run.offset = run.late = run.rejected = run.pulses = 0;
    run.count = count;
    run.parameter = parameter;
    run.deadline = deadline;
    run.timed = timed;
    run.v3 = false;
    run.edges = false;
#if PROBE_HIL_EXPERIMENTAL
    run.hil = run.hil_initialized = run.hil_release_failed = false;
    run.route_generation = 0;
    memset(&route_tx, 0, sizeof route_tx);
    run.hil_time_offset = 0;
#endif
    run.began = run.pending = run.reply_pending = run.pulse_allowed = false;
    run.state = RUN_ACTIVE;
    probe_put32(reply, run.id);
    *size = 4;
}

static uint16_t package_header(const uint8_t *package, size_t size, size_t *header) {
    if (!probe_macro_validate(package, size, (uint32_t)(uintptr_t)memory.image)) return STATUS_INVALID;
    *header = probe_get16(package + 4) >= MACRO_V3_ABI ? probe_get32(package + 60) :
              probe_get16(package + 4) == MACRO_TIMED_ABI ? MACRO_TIMED_HEADER_SIZE : MACRO_HEADER_SIZE;
#if !PROBE_PROFILE_CONNECTED
    if (probe_get16(package + 4) == MACRO_TIMED_ABI) return STATUS_UNSUPPORTED;
#endif
    return 0;
}

static void accept_package(const uint8_t *package, size_t size, size_t header) {
    memcpy(memory.image, package + header, size - header);
#ifndef PROBE_MACRO_NATIVE_TEST
    __asm volatile("dsb\n isb" ::: "memory");
#endif
    memcpy(manifest, package, header);
    if (motion_identity != UINT32_MAX) ++motion_identity;
    run.state = RUN_NONE;
}

static void reply_slot(uint8_t *reply, uint32_t *size, const uint8_t *header, size_t length) {
    probe_put32(reply, (uint32_t)(uintptr_t)memory.image);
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
        if (probe_get16(manifest + 4) >= MACRO_V3_ABI) return STATUS_UNSUPPORTED;
        header = probe_get16(manifest + 4) == MACRO_TIMED_ABI ? MACRO_TIMED_HEADER_SIZE : MACRO_HEADER_SIZE;
        bytes = header + probe_get32(manifest + 48);
        memcpy(staging, manifest, header);
        memcpy(staging + header, memory.image, bytes - header);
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

#if PROBE_BENCH_PERSISTENCE
static uint16_t bench_status(bench_result result) {
    return result == BENCH_OK ? 0 : result == BENCH_INVALID ? STATUS_INVALID :
           result == BENCH_DENIED ? STATUS_DENIED : STATUS_CONFLICT;
}

static bool bench_name(const uint8_t *data, char name[16]) {
    memcpy(name, data, 16);
    size_t index = 0;
    while (index < 16 && name[index]) ++index;
    if (!index || index == 16) return false;
    while (index < 16) if (name[index++]) return false;
    return true;
}

static uint16_t bench_command(probe_session *session, const probe_packet *request, uint8_t *reply, uint32_t *size) {
    static bench_workspace workspace;
    if (session->mode != PROBE_OBSERVE) return STATUS_DENIED;
    if (probe_macro_active()) return STATUS_CONFLICT;
    for (size_t index = 0; index < PROBE_RESOURCE_SLOTS; ++index)
        if (session->resources.driver[index] || session->resources.observers[index]) return STATUS_CONFLICT;
    const uint8_t *data = request->payload;
    if (request->command == CMD_BENCH_PROVISION) {
        if (request->size != 32) return STATUS_INVALID;
        if (received) return STATUS_CONFLICT;
        return bench_status(probe_bench_board_provision(data));
    }
    const bench_store *store = probe_bench_board_store();
    if (!store) return STATUS_UNSUPPORTED;
    if (request->command == CMD_BENCH_CAPS) {
        if (request->size) return STATUS_INVALID;
        probe_put32(reply, BENCH_STORE_RECORDS);
        probe_put32(reply + 4, store->module_quota);
        probe_put32(reply + 8, store->config_quota);
        probe_put32(reply + 12, store->bank_size);
        reply[16] = store->writable;
        *size = 17;
        return 0;
    }
    if (request->command == CMD_BENCH_UPLOAD) {
        if (request->size <= 4) return STATUS_INVALID;
        uint32_t offset = probe_get32(data), length = request->size - 4;
        if (offset > sizeof staging || length > sizeof staging - offset || (offset && offset != received)) return STATUS_INVALID;
        memcpy(staging + offset, data + 4, length);
        received = offset + length;
        return 0;
    }
    if (request->command == CMD_BENCH_COMMIT) {
        if (request->size != 28) return STATUS_INVALID;
        char name[16];
        uint32_t kind = probe_get32(data), length = probe_get32(data + 20);
        if (!bench_name(data + 4, name) || length != received || !length || probe_get32(data + 24) != probe_crc32(staging, length)) {
            received = 0;
            return STATUS_INVALID;
        }
        uint16_t status = 0;
        if (kind == BENCH_STORE_MODULE) {
            size_t header;
            status = package_header(staging, length, &header);
            if (!status && memcmp(name, staging + 16, 16)) status = STATUS_INVALID;
        } else if (kind != BENCH_STORE_CONFIG) status = STATUS_INVALID;
        if (!status) status = bench_status(bench_store_replace(store, &workspace, kind, name, staging, length));
        received = 0;
        return status;
    }
    if (received) return STATUS_CONFLICT;
    if (request->command == CMD_BENCH_LIST) {
        if (request->size != 4) return STATUS_INVALID;
        bench_result result = bench_store_scan(store, &workspace);
        if (result != BENCH_OK && result != BENCH_EMPTY) return bench_status(result);
        uint32_t index = probe_get32(data);
        probe_put32(reply, workspace.generation);
        probe_put32(reply + 4, workspace.count);
        *size = 8;
        if (index != UINT32_MAX) {
            if (index >= workspace.count) return STATUS_INVALID;
            const bench_record *record = &workspace.records[index];
            probe_put32(reply + 8, record->kind);
            memcpy(reply + 12, record->name, 16);
            probe_put32(reply + 28, record->size);
            probe_put32(reply + 32, record->crc);
            *size = 36;
        }
        return 0;
    }
    if (request->command == CMD_BENCH_SAVE) {
        if (request->size) return STATUS_INVALID;
        if (!manifest[0]) return STATUS_CONFLICT;
        bool v3 = probe_get16(manifest + 4) >= MACRO_V3_ABI;
        size_t header = v3 ? probe_get32(manifest + 60) :
                        probe_get16(manifest + 4) == MACRO_TIMED_ABI ? MACRO_TIMED_HEADER_SIZE : MACRO_HEADER_SIZE;
        size_t bytes = header + (v3 ? probe_get32(manifest + 32) + probe_get32(manifest + 40) : probe_get32(manifest + 48));
        memcpy(staging, manifest, header);
        memcpy(staging + header, memory.image, bytes - header);
        return bench_status(bench_store_replace(store, &workspace, BENCH_STORE_MODULE, (const char *)manifest + 16, staging, bytes));
    }
    if (request->command == CMD_BENCH_READ || request->command == CMD_BENCH_REMOVE || request->command == CMD_BENCH_RESTORE) {
        if (request->size != (request->command == CMD_BENCH_READ ? 26u : 20u)) return STATUS_INVALID;
        char name[16];
        uint32_t kind = probe_get32(data);
        if (!bench_name(data + 4, name)) return STATUS_INVALID;
        if (request->command == CMD_BENCH_REMOVE)
            return bench_status(bench_store_replace(store, &workspace, kind, name, NULL, 0));
        if (request->command == CMD_BENCH_READ) {
            uint32_t length = probe_get16(data + 24);
            if (!length || length > PROBE_MAX_PAYLOAD) return STATUS_INVALID;
            bench_result result = bench_store_read(store, &workspace, kind, name, probe_get32(data + 20), reply, length);
            if (result == BENCH_OK) *size = length;
            return bench_status(result);
        }
        if (kind != BENCH_STORE_MODULE) return STATUS_INVALID;
        bench_result result = bench_store_scan(store, &workspace);
        if (result != BENCH_OK) return bench_status(result);
        uint32_t bytes = 0;
        for (uint32_t index = 0; index < workspace.count; ++index)
            if (workspace.records[index].kind == kind && !strcmp(workspace.records[index].name, name)) bytes = workspace.records[index].size;
        if (!bytes || bytes > sizeof staging) return STATUS_CONFLICT;
        result = bench_store_read(store, &workspace, kind, name, 0, staging, bytes);
        if (result != BENCH_OK) return bench_status(result);
        size_t header;
        uint16_t status = package_header(staging, bytes, &header);
        if (!status) accept_package(staging, bytes, header);
        return status;
    }
    return STATUS_UNSUPPORTED;
}
#endif

uint16_t probe_macro_command(probe_session *session, const probe_gpio_io *gpio, const probe_packet *request,
                             uint8_t *reply, uint32_t *size, uint64_t now) {
    probe_resources *resources = &session->resources;
    (void)gpio;
    const uint8_t *data = request->payload;
#if PROBE_BENCH_PERSISTENCE
    if (request->command >= CMD_BENCH_CAPS && request->command <= CMD_BENCH_PROVISION)
        return bench_command(session, request, reply, size);
#endif
#if PROBE_HIL_EXPERIMENTAL
    if (request->command == CMD_MODULE_CAPS) {
        if (request->size) return STATUS_INVALID;
        probe_put32(reply, 4);
        uint32_t services = MODULE_GPIO | MODULE_LOGICAL_GPIO | MODULE_ROUTE_EVENTS | MODULE_EVENTS | MODULE_TUNNEL | MODULE_EDGES;
    #if PROBE_BLACKPILL
        services |= MODULE_HAS_UART | MODULE_HAS_PWM | MODULE_HAS_SPI | MODULE_STREAM;
    #endif
        probe_put32(reply + 4, services);
        probe_put32(reply + 8, (uint32_t)(uintptr_t)memory.image);
        *size = 12;
        return 0;
    }
    if (request->command == CMD_MODULE_ROUTE_CAPS) {
        if (request->size) return STATUS_INVALID;
        probe_put32(reply, PROBE_HIL_ROUTE_CAPS_VERSION);
        probe_put32(reply + 4, 24);
        probe_put32(reply + 8, PROBE_BOARD_DATA_GPIO_MASK);
        probe_put32(reply + 12, PROBE_HIL_ROUTE_PORT_LIMIT);
        probe_put32(reply + 16, PROBE_HIL_ROUTE_CAP_DIGITAL | PROBE_HIL_ROUTE_CAP_WARM_REBIND |
                    PROBE_HIL_ROUTE_CAP_TRANSACTION | PROBE_HIL_ROUTE_CAP_CAPTURE
#if PROBE_BLACKPILL
                    | PROBE_HIL_ROUTE_CAP_SPLIT | PROBE_HIL_ROUTE_CAP_IDLE_STREAM | PROBE_HIL_ROUTE_CAP_IDLE_DEVICE | PROBE_HIL_ROUTE_CAP_ENV
#endif
                    );
        probe_put32(reply + 20, PROBE_HIL_ROUTE_QUAL_UNIT_TESTED);
        *size = 24;
        return 0;
    }
    if (request->command == CMD_MODULE_ROUTE_STATUS) {
        if (request->size != 4) return STATUS_INVALID;
        if (!is_module() || !run.hil || run.state == RUN_NONE || probe_get32(data) != run.id)
            return STATUS_CONFLICT;
        probe_put32(reply, 1);
        probe_put32(reply + 4, run.id);
        probe_put32(reply + 8, run.route_generation);
        reply[12] = manifest[52];
        memcpy(reply + 13, run.pins, manifest[52]);
        *size = 13 + manifest[52];
        return 0;
    }
    if (request->command == CMD_MODULE_ROUTE_PREPARE || request->command == CMD_MODULE_ROUTE_CONTROL)
        return route_transaction(resources, request, reply, size);
    if (request->command == CMD_MODULE_REBIND) {
        if (route_pending()) return STATUS_CONFLICT;
#if PROBE_HIL_EXPERIMENTAL
        return probe_macro_hil_rebind(resources, data, request->size, reply, size);
#else
        return STATUS_UNSUPPORTED;
#endif
    }
    if (request->command >= CMD_MODULE_PATCH && request->command <= CMD_MODULE_METRICS) {
        if (!is_module() || !run.hil || run.state == RUN_NONE) return STATUS_CONFLICT;
        return module_command(request, reply, size, run.state == RUN_ACTIVE, manifest);
    }
#endif
    if (request->command == CMD_MACRO_V3_CAPS) {
        if (request->size) return STATUS_INVALID;
        probe_put32(reply, MACRO_V3_ABI);
        probe_put32(reply + 4, MACRO_V3_IMAGE_LIMIT);
        probe_put32(reply + 8, MACRO_V3_DATA_LIMIT);
        probe_put32(reply + 12, MACRO_V3_ENDPOINT_LIMIT);
        probe_put32(reply + 16, MACRO_V3_FIELD_LIMIT);
        probe_put32(reply + 20, v3_services.capabilities);
        probe_put32(reply + 24, (uint32_t)(uintptr_t)memory.image);
        probe_put32(reply + 28, (uint32_t)(uintptr_t)memory.data);
        *size = 32;
        return 0;
    }
    if (request->command == CMD_MACRO_V3_DESCRIBE) {
        if (request->size) return STATUS_INVALID;
        if (!manifest[0] || probe_get16(manifest + 4) < MACRO_V3_ABI) return STATUS_CONFLICT;
        *size = probe_get32(manifest + 60);
        memcpy(reply, manifest, *size);
        return 0;
    }
    if (request->command == CMD_MACRO_V3_EDGE_INFO) {
        if (request->size) return STATUS_INVALID;
        probe_put32(reply, EDGE_CAPTURE_RESOLUTION_US);
        probe_put32(reply + 4, UINT32_MAX);
        probe_put32(reply + 8, EDGE_CAPTURE_LIMIT);
        probe_put32(reply + 12, 1000000);
        *size = 16;
        return 0;
    }
    if (request->command == CMD_MACRO_V3_RESULTS) {
        if (request->size != 4) return STATUS_INVALID;
        if (!run.v3 || run.state == RUN_NONE || probe_get32(data) != run.id) return STATUS_CONFLICT;
        reply[0] = manifest[54];
        for (uint32_t index = 0; index < manifest[54]; ++index) probe_put32(reply + 1 + 4 * index, run.results[index]);
        *size = 1 + 4 * manifest[54];
        return 0;
    }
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
#if PROBE_HIL_EXPERIMENTAL
            if (run.hil) {
                probe_put32(reply + 9, run.hil_period);
                probe_put32(reply + 13, run.hil_overruns);
                probe_put32(reply + 17, (uint32_t)run.hil_max_latency);
                probe_put32(reply + 21, (uint32_t)(run.hil_max_latency >> 32));
                reply[25] = run.hil_error;
                reply[26] = run.hil_release_failed;
                probe_put32(reply + 27, (uint32_t)run.deadline);
                probe_put32(reply + 31, (uint32_t)(run.deadline >> 32));
                if ((run.hil_inputs | run.hil_outputs) >> PINOUT_LEGACY_CHANNELS) {
                    probe_put32(reply + 35, run.hil_inputs);
                    probe_put32(reply + 39, run.hil_outputs);
                    *size = 43;
                } else {
                    probe_put16(reply + 35, (uint16_t)run.hil_inputs);
                    probe_put16(reply + 37, (uint16_t)run.hil_outputs);
                    *size = 39;
                }
            }
#endif
            if (run.timed) {
                probe_put32(reply + 9, run.late);
                probe_put32(reply + 13, run.rejected);
                probe_put32(reply + 17, run.pulses);
                *size = 21;
            }
        } else if (!probe_macro_active()) return STATUS_CONFLICT;
        else if (request->command == CMD_MACRO_STOP) {
            finish(resources, RUN_STOPPED);
    #if PROBE_HIL_EXPERIMENTAL
            if (run.hil && run.hil_owned) return STATUS_DENIED;
    #endif
        }
        else {
    #if PROBE_HIL_EXPERIMENTAL
            if (run.hil && !is_module()) return STATUS_UNSUPPORTED;
    #endif
            if (run.pending) return STATUS_CONFLICT;
            run.message = probe_get32(data + 4);
            run.pending = true;
        }
        return 0;
    }
    if (probe_macro_active()) return STATUS_CONFLICT;
    switch (request->command) {
        case CMD_MACRO_V3_START: {
            if (!manifest[0] || probe_get16(manifest + 4) < MACRO_V3_ABI) return STATUS_CONFLICT;
            if (probe_get16(manifest + 6) == MACRO_V3_HIL) {
#if PROBE_HIL_EXPERIMENTAL
                bool module = is_module();
                bool observing = module && session->mode == PROBE_OBSERVE;
                if ((!observing && session->mode != PROBE_COOPERATIVE) || session->stopped || session->dap_owned ||
                    (module && (manifest[55] & 1) && session->loopback) || probe_deadline_reached(session, now)) return STATUS_DENIED;
                if (request->size < 16 || !data || !probe_get32(data) || probe_get16(data + 4) > (module ? 1 : 0) ||
                    data[6] != manifest[52] || data[7] != manifest[53] ||
                    request->size != (module ? 28u : 16u) + data[6] + 4u * data[7]) return STATUS_INVALID;
                const uint8_t *limits = data + 12 + data[6] + 4u * data[7];
                uint64_t duration = probe_get32(limits);
                if (module) duration |= (uint64_t)probe_get32(limits + 4) << 32;
                if (UINT64_MAX - now < duration || (!module && (!duration || now + duration > session->deadline_us)))
                    return STATUS_DENIED;
                uint32_t parameters[MACRO_V3_FIELD_LIMIT];
                for (uint32_t index = 0; index < data[7]; ++index)
                    parameters[index] = probe_get32(data + 12 + data[6] + 4 * index);
                if (observing) {
                    for (unsigned i = 0; i < manifest[52]; ++i)
                        if (probe_get32(manifest + 80 + i * 20) != MACRO_V3_CAPTURE) return STATUS_DENIED;
                }
                uint32_t inputs, outputs;
                uint16_t status = probe_macro_hil_prepare(data + 12, data[6], parameters, data[7],
                                                           probe_get32(data + 8), &inputs, &outputs);
                if (status) return status;
                begin_run(0, 0, now + duration, false, reply, size);
                run.v3 = run.hil = true;
                run.hil_period = probe_get32(data);
                if (module) {
                    module_prepare(run.id, run.hil_period, run.parameters, run.results, manifest[55] & 1,
                                   &run.route);
                    instance.event_only = data[4];
                    instance.limit = probe_get32(limits + 8) | ((uint64_t)probe_get32(limits + 12) << 32);
                    instance.duration_end = duration ? now + duration : 0;
                    if (!duration || run.deadline > session->deadline_us) run.deadline = session->deadline_us;
                }
                run.hil_last = now;
                run.hil_max_latency = 0;
                run.hil_overruns = 0;
                run.hil_error = HIL_ERROR_NONE;
                run.hil_initialized = probe_hil_rp2350_init(&hil, session, gpio);
                if (!run.hil_initialized || !probe_hil_rp2350_acquire(&hil, inputs, outputs)) {
                    hil_fail(resources, RUN_FAILED, HIL_ERROR_ACQUIRE);
                    return STATUS_DENIED;
                }
                if (module && (manifest[55] >> 4)) {
#if PROBE_BLACKPILL
                    status = module_devices_start(session,manifest,&run.route);
#else
                    status = STATUS_UNSUPPORTED;
#endif
                    if (status) {
                        hil_fail(resources, RUN_FAILED, HIL_ERROR_ACQUIRE);
                        return status;
                    }
                }
                if (module && (manifest[55] & 4)) {
#if PROBE_BLACKPILL
                    status = module_stream_start(session, manifest, &run.route);
#else
                    status = STATUS_UNSUPPORTED;
#endif
                    if (status) {
                        hil_fail(resources, RUN_FAILED, HIL_ERROR_ACQUIRE);
                        return status;
                    }
                } else if (module && (manifest[55] & 2)) {
                    status = module_capture_start(session, manifest, &run.route);
                    if (status) {
                        hil_fail(resources, RUN_FAILED, HIL_ERROR_ACQUIRE);
                        return status;
                    }
                }
                uint64_t started;
                if (!hil_time(&started) || UINT64_MAX - started < run.hil_period) {
                    hil_fail(resources, RUN_FAILED, HIL_ERROR_CLOCK); return STATUS_DENIED;
                }
                if (started >= run.deadline) { hil_fail(resources, RUN_TIMEOUT, HIL_ERROR_TIMEOUT); return STATUS_DENIED; }
                run.hil_next = started;
                uint32_t setup = run.hil_period;
                if (module && setup < 1000) setup = 1000;
                uint64_t cutoff = run.deadline - started < setup ? run.deadline : started + setup;
                if (!probe_hil_rp2350_arm(&hil, cutoff) || !probe_hil_rp2350_valid(&hil) ||
                    !hil_time(&started) || started >= cutoff) {
                    hil_fail(resources, RUN_FAILED, HIL_ERROR_CUTOFF); return STATUS_DENIED;
                }
                return 0;
#else
                return STATUS_UNSUPPORTED;
#endif
            }
            bool timed = probe_get16(manifest + 6) == MACRO_V3_TIMED;
            if (session->mode != (timed ? PROBE_COOPERATIVE : PROBE_OBSERVE)) return STATUS_DENIED;
#if !defined(PROBE_MACRO_V3_TIMED_OFFLINE_TEST) || !PROBE_PROFILE_CONNECTED || PROBE_RUNTIME_PINOUT
            if (timed) return STATUS_UNSUPPORTED;
#endif
            if (request->size < 12 || data[6] != manifest[52] || data[7] != manifest[53] ||
                request->size != 12u + data[6] + 4u * data[7] || !probe_get16(data + 4) ||
                probe_get16(data + 4) > probe_get32(manifest + 56)) return STATUS_INVALID;
            if (probe_get32(data + 8) != probe_crc32(manifest, probe_get32(manifest + 60))) return STATUS_CONFLICT;
            uint32_t mask = 0, parameters[MACRO_V3_FIELD_LIMIT];
            for (uint32_t index = 0; index < data[6]; ++index) {
                uint8_t pin = data[12 + index];
                if (timed && index == 1) pin &= (uint8_t)~TIMED_IO_OPEN_DRAIN;
                if (pin >= (timed ? 16 : PROBE_BOARD_DATA_GPIO_COUNT) || (mask & (1u << pin))) return STATUS_INVALID;
                mask |= 1u << pin;
            }
            for (uint32_t index = 0; index < data[7]; ++index) {
                parameters[index] = probe_get32(data + 12 + data[6] + 4 * index);
                if (!v3_in_range(v3_field(false, index), parameters[index])) return STATUS_INVALID;
            }
            bool edges = probe_get16(manifest + 6) == MACRO_V3_EDGES;
            uint64_t deadline = now + 2000000u;
            if (edges && deadline > session->deadline_us) deadline = session->deadline_us;
            uint16_t status;
            if (timed) {
#if defined(PROBE_MACRO_V3_TIMED_OFFLINE_TEST) && PROBE_PROFILE_CONNECTED && !PROBE_RUNTIME_PINOUT
                uint32_t duration = probe_get32(data);
                if (duration < 10 || duration > 10000) return STATUS_INVALID;
                deadline = now + (uint64_t)duration * 1000;
                status = probe_timed_io_start(session, gpio, data[12], data[13], deadline);
#else
                return STATUS_UNSUPPORTED;
#endif
            } else if (edges) {
                if (probe_get32(data) != 1000000) return STATUS_INVALID;
                status = probe_edge_capture_start(session, data + 12, data[6], deadline);
            } else {
                bool wide = mask >> PINOUT_LEGACY_CHANNELS;
                uint8_t settings[13] = {0};
                memcpy(settings, data, 6);
                if (wide) {
                    probe_put32(settings + 6, mask);
                    settings[12] = 32;
                } else probe_put16(settings + 6, (uint16_t)mask);
                status = capture(resources, CMD_CAPTURE_START, settings, wide ? 13 : 10, NULL, 0);
            }
            if (status) return status;
            begin_run(probe_get16(data + 4), 0, deadline, timed, reply, size);
            init_v3(data + 12, data[6], parameters, data[7], &v3_services);
            run.edges = edges;
            run.mask = mask;
            if (timed) run.pins[1] &= (uint8_t)~TIMED_IO_OPEN_DRAIN;
            return 0;
        }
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
            if (probe_get16(manifest + 4) >= MACRO_V3_ABI) return STATUS_UNSUPPORTED;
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
