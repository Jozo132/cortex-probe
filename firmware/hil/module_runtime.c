#include "hil/module_runtime.h"
#include "macro/module.h"
#include "hil/rp2350.h"
#include "scheduler/edge_capture.h"
#include <string.h>
#ifdef PROBE_BLACKPILL
#include "pico.h"
#define PROBE_TIME_CRITICAL(fn) __not_in_flash_func(fn)
#else
#define PROBE_TIME_CRITICAL(fn) fn
#endif

module_runtime instance;
static module_runtime *const m = &instance;

static void put64(uint8_t *out, uint64_t value) {
    probe_put32(out, (uint32_t)value);
    probe_put32(out + 4, (uint32_t)(value >> 32));
}

static uint64_t get64(const uint8_t *in) {
    return probe_get32(in) | ((uint64_t)probe_get32(in + 4) << 32);
}

static bool emit(uint32_t type, uint32_t value) {
    ++m->sequence;
    if (m->count == 64) {
        if (m->dropped != UINT32_MAX) ++m->dropped;
        return false;
    }
    uint8_t *p = m->events[(m->first + m->count++) % 64];
    probe_put32(p, m->sequence);
    probe_put32(p + 4, m->context.revision);
    put64(p + 8, m->context.tick);
    put64(p + 16, m->context.time_us);
    probe_put32(p + 24, type);
    probe_put32(p + 28, value);
    return true;
}

static int peek(void) { return m->rx.count ? m->rx.bytes[m->rx.first] : -1; }
static uint32_t available(void) { return m->rx.count; }
static uint32_t writable(void) { return m->context.connected ? sizeof m->tx.bytes - m->tx.count : 0; }

static int receive(void) {
    int value = peek();
    if (value >= 0) {
        --m->rx.count;
        m->rx.first = (m->rx.first + 1) % sizeof m->rx.bytes;
    }
    return value;
}

static bool transmit(uint8_t byte) {
    if (!writable()) return false;
    m->tx.bytes[(m->tx.first + m->tx.count++) % sizeof m->tx.bytes] = byte;
    return true;
}

void module_prepare(uint32_t id, uint32_t period, uint32_t *parameters, uint32_t *results, bool tunnel,
                    const probe_hil_route *route) {
    memset(m, 0, sizeof *m);
    m->services = (module_services){4, sizeof(module_services),
        MODULE_GPIO | MODULE_LOGICAL_GPIO | MODULE_ROUTE_EVENTS | MODULE_EVENTS | (tunnel ? MODULE_TUNNEL : 0),
        emit, receive, transmit, peek, available, writable, NULL, NULL, NULL, NULL, NULL};
    m->context = (module_context){.services = &m->services, .size = sizeof(module_context),
        .run_id = id, .period_us = period, .parameters = parameters, .results = results,
        .port_count = route->port_count, .input_ports = route->input_ports, .output_ports = route->output_ports};
}

bool module_rebind_baseline(const uint8_t *manifest, const probe_hil_route *route, uint32_t inputs) {
    if (!manifest || !route || route->port_count != manifest[52] || m->context.port_count != route->port_count)
        return false;
    uint32_t levels = 0;
    for (unsigned port = 0; port < route->port_count; ++port) {
        if ((route->input_ports & (UINT32_C(1) << port)) &&
            (inputs & (UINT32_C(1) << route->endpoint_gpio[port]))) levels |= UINT32_C(1) << port;
    }
    m->context.inputs = levels;
    m->context.changed = 0;
    return true;
}

uint16_t module_capture_start(probe_session *session, const uint8_t *manifest, const probe_hil_route *route) {
    if (m->capturing) return STATUS_CONFLICT;
    m->edge_ports = 0;
    uint8_t channels[EDGE_CAPTURE_LIMIT];
    if (!route || route->port_count != manifest[52]) return STATUS_INVALID;
    for (unsigned i = 0; i < manifest[52]; ++i) {
        if (probe_get32(manifest + 80 + i * 20) != MACRO_V3_CAPTURE) continue;
        if (m->edge_ports >= EDGE_CAPTURE_LIMIT) return STATUS_INVALID;
        m->ports[m->edge_ports] = (uint8_t)i;
        channels[m->edge_ports++] = route->endpoint_gpio[i];
    }
    m->capture_epoch = probe_hil_rp2350_now();
    uint16_t status = probe_edge_stream_start(session, channels, m->edge_ports);
    if (status) return status;
    m->capturing = true;
    m->services.features |= MODULE_EDGES;
    m->context.edges = m->edges;
    return 0;
}

uint8_t module_capture_service(void) {
    for (unsigned i = 0; i < 32; ++i) {
        uint32_t endpoint, level;
        uint64_t stamp;
        uint8_t state = probe_edge_stream_next(&endpoint, &level, &stamp);
        if (state != EDGE_CAPTURE_INITIAL && state != EDGE_CAPTURE_EDGE) return state;
        if (!endpoint || endpoint > m->edge_ports || m->context.edge_count == 64) return EDGE_CAPTURE_OVERFLOW;
        // Preserve zero as the initial-level marker on every new channel.
        if (state == EDGE_CAPTURE_EDGE) stamp += m->capture_offset;
        // Order observations within this batch, breaking ties by logical port.
        module_edge item = {stamp, m->ports[endpoint - 1], level};
        unsigned n = m->context.edge_count++;
        while (n && (m->edges[n-1].offset_us > stamp ||
               (m->edges[n-1].offset_us == stamp && m->edges[n-1].port > item.port))) {
            m->edges[n] = m->edges[n-1];
            --n;
        }
        m->edges[n] = item;
    }
    return EDGE_CAPTURE_EMPTY;
}

void module_cleanup(void) {
    if (m->capturing) {
        probe_edge_capture_stop();
        m->capturing = false;
    }
    if (!m->initialized) return;
    m->initialized = false;
    module_invoke(MODULE_STOP);
    module_invoke(MODULE_RESET);
    module_invoke(MODULE_DESTROY);
    m->rx.count = m->tx.count = 0;
    m->context.connected = 0;
}

bool PROBE_TIME_CRITICAL(module_update)(const uint8_t *manifest, const probe_hil_route *route, uint32_t inputs, uint32_t *outputs,
                   uint64_t now, uint64_t scheduled, uint64_t wall_start, bool message, uint32_t value) {
    if (!route || route->port_count != manifest[52] || !outputs) return false;
    module_context *c = &m->context;
    c->time_us = now;
    c->scheduled_us = scheduled;
    c->message = value;
    c->has_message = message;
    uint32_t levels = 0;
    for (unsigned i = 0; i < manifest[52]; ++i) {
        if (inputs & (UINT32_C(1) << route->endpoint_gpio[i])) levels |= UINT32_C(1) << i;
    }
    c->changed = levels ^ c->inputs;
    c->inputs = levels;
    bool patch = m->pending && c->tick >= m->patch_tick && now >= m->patch_time;
    if (patch) {
        memcpy((void *)c->parameters, m->values, manifest[53] * sizeof(uint32_t));
        ++c->revision;
        m->applied_tick = c->tick;
        m->applied_time = now;
        m->pending = false;
        emit(0, c->revision);
    }
    if (!m->initialized) {
        m->initialized = true;
        if (module_invoke(MODULE_INIT) || module_invoke(MODULE_START)) return false;
    }
    bool received = false;
    for (uint32_t i = 0; i < c->device_count; ++i) received |= c->devices[i].rx_count != 0;
    if (c->route_events || received || !m->event_only || !c->tick || c->changed || c->edge_count || patch || message || available()) {
        uint32_t status = module_invoke(MODULE_STEP);
        if (status > MODULE_DONE || (c->outputs & ~c->output_ports)) return false;
        m->done = status == MODULE_DONE;
    }
    for (unsigned i = 0; i < manifest[52]; ++i)
        if (c->outputs & (UINT32_C(1) << i))
            *outputs |= UINT32_C(1) << route->endpoint_gpio[i];
    uint64_t end = probe_hil_rp2350_now();
    if (end < wall_start || now < scheduled || c->tick == UINT64_MAX) return false;
    m->elapsed += end - wall_start;
    if (end - wall_start > m->maximum) m->maximum = end - wall_start;
    if (now - scheduled > m->jitter) m->jitter = now - scheduled;
    c->route_events = 0;
    c->edge_count = 0;
    if (++c->tick == m->limit) m->done = true;
    return true;
}

uint16_t module_command(const probe_packet *r, uint8_t *reply, uint32_t *size, bool active,
                        const uint8_t *manifest) {
    const uint8_t *p = r->payload;
    module_context *c = &m->context;
    if (r->size < 4 || probe_get32(p) != c->run_id) return STATUS_CONFLICT;
    if (r->command == CMD_MODULE_PATCH) {
        if (r->size != 24u + 4u * manifest[53] || !manifest[53]) return STATUS_INVALID;
        if (!active || m->pending || c->revision == UINT32_MAX || probe_get32(p + 4) != c->revision)
            return STATUS_CONFLICT;
        uint64_t tick = get64(p + 8), time = get64(p + 16);
        if ((tick && tick < c->tick) || (time && time <= c->time_us)) return STATUS_CONFLICT;
        for (unsigned i = 0; i < manifest[53]; ++i) {
            const uint8_t *field = manifest + 64 + manifest[52] * 20 + i * 28;
            uint32_t v = probe_get32(p + 24 + i * 4);
            uint32_t lo = probe_get32(field + 20), hi = probe_get32(field + 24);
            if (probe_get32(field + 16) == MACRO_V3_U32 ? v < lo || v > hi :
                (int32_t)v < (int32_t)lo || (int32_t)v > (int32_t)hi) return STATUS_INVALID;
            m->values[i] = v;
        }
        m->patch_tick = tick;
        m->patch_time = time;
        m->pending = true;
        *size = 0;
        return 0;
    }
    if (r->size != 4) return STATUS_INVALID;
    if (r->command == CMD_MODULE_EVENTS) {
        probe_put32(reply, m->dropped);
        *size = 4;
        while (m->count && *size + 32 <= PROBE_MAX_PAYLOAD) {
            memcpy(reply + *size, m->events[m->first], 32);
            m->first = (m->first + 1) % 64;
            --m->count;
            *size += 32;
        }
        return 0;
    }
    put64(reply, c->tick);
    put64(reply + 8, c->time_us);
    put64(reply + 16, m->elapsed);
    put64(reply + 24, m->maximum);
    put64(reply + 32, m->jitter);
    put64(reply + 40, m->applied_tick);
    put64(reply + 48, m->applied_time);
    probe_put32(reply + 56, c->revision);
    probe_put32(reply + 60, m->dropped);
    probe_put32(reply + 64, m->count);
    *size = 68;
    return 0;
}
