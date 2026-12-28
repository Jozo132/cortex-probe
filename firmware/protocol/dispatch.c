#include "dispatch.h"
#include "board/onboard.h"
#include "macro/module.h"

#include <string.h>

#ifdef PROBE_BLACKPILL
#include "build_id.h"
#endif
#ifndef PROBE_BUILD_ID
#define PROBE_BUILD_ID "native"
#endif
#ifndef PROBE_PROFILE_CONNECTED
#define PROBE_PROFILE_CONNECTED 0
#endif
#ifndef PROBE_PROFILE_NAME
#define PROBE_PROFILE_NAME "blackpill-standalone"
#endif
static const char info[] = "{\"product\":\"cortex-probe\",\"firmware\":\"0.1.0\",\"board\":\"rp2350a-blackpill\",\"protocol\":1,"
    "\"buildId\":\"" PROBE_BUILD_ID "\",\"profile\":\"" PROBE_PROFILE_NAME "\"}";
#if defined(PROBE_BLACKPILL) && PROBE_BUTTON_ACTIVE >= 0
#define BUTTON_CONFIGURED "true"
#else
#define BUTTON_CONFIGURED "false"
#endif
#if defined(PROBE_BLACKPILL) && PROBE_LED1_ACTIVE >= 0
#define LED1_CONFIGURED "true"
#else
#define LED1_CONFIGURED "false"
#endif
#if defined(PROBE_BLACKPILL) && PROBE_LED2_ACTIVE >= 0
#define LED2_CONFIGURED "true"
#else
#define LED2_CONFIGURED "false"
#endif
#if PROBE_PROFILE_CONNECTED
#define SWD_CONFIGURED "true"
#else
#define SWD_CONFIGURED "false"
#endif
#if PROBE_RUNTIME_PINOUT
#define DRIVE_CONFIGURED "false"
#define PINOUT_CONFIGURED "true"
#define ROUTED_DRIVE_CONFIGURED "true"
#else
#define DRIVE_CONFIGURED SWD_CONFIGURED
#define PINOUT_CONFIGURED "false"
#define ROUTED_DRIVE_CONFIGURED "false"
#endif
static const char capabilities[] =
    "{\"maxPayload\":1024,\"gpioInput\":true,\"onboardSelfTest\":true,"
    "\"buttonConfigured\":" BUTTON_CONFIGURED ",\"led1Configured\":" LED1_CONFIGURED ",\"led2Configured\":" LED2_CONFIGURED ","
    "\"tunnelSoftwareLoopback\":true,\"dapIdentification\":true,\"externalDrive\":" DRIVE_CONFIGURED ","
    "\"gpioReceiveLease\":" SWD_CONFIGURED ",\"gpioDriveBatch\":" DRIVE_CONFIGURED ","
    "\"asyncStimulus\":" DRIVE_CONFIGURED ",\"stepDirQuadrature\":" DRIVE_CONFIGURED ","
    "\"dirPwm\":" DRIVE_CONFIGURED ",\"halfBridge\":" DRIVE_CONFIGURED ","
    "\"analogIn\":false,\"analogOut\":false,\"voltageSense\":false,"
    "\"targetPower\":false,\"hardwareIsolation\":false,\"capture\":true,\"internalTiming\":true,"
    "\"gpioStatus\":true,\"internalHardwareTests\":true,\"romBootsel\":true,\"cpuActivity\":true,\"packedCapture\":true,\"captureRle\":"
    "true,\"continuousCapture\":true,"
    "\"runtimePinout\":" PINOUT_CONFIGURED ",\"routedStimulus\":" ROUTED_DRIVE_CONFIGURED ","
    "\"receiverPolicy\":" PINOUT_CONFIGURED ",\"autoSwap\":true";

static const char *json_bool(bool value) { return value ? "true" : "false"; }

static bool append_capability_text(uint8_t *data, size_t *size, const char *text) {
    while (*text) {
        if (*size >= PROBE_MAX_PAYLOAD - 1) return false;
        data[(*size)++] = (uint8_t)*text++;
    }
    data[*size] = 0;
    return true;
}

static bool arm_master_enabled(const probe_state *state) {
    return PROBE_PROFILE_CONNECTED && (!state->runtime_pinout ||
        (state->debug_protocol == PROBE_DEBUG_ARM && (state->debug_interfaces & PROBE_DEBUG_MASTER)));
}

static bool swd_valid_dpidr(const uint8_t *data, uint32_t size) {
    if (size != 5 || data[0] != 0) return false;
    uint32_t id = probe_get32(data + 1);
    return id != 0 && id != UINT32_C(0xffffffff) && (id & 1u) != 0;
}

static bool wch_master_enabled(const probe_state *state) {
    return state->debug_protocol == PROBE_DEBUG_WCH && (state->debug_interfaces & PROBE_DEBUG_MASTER);
}

static uint32_t write_capabilities(const probe_state *state, uint8_t *data) {
    const char *swd = json_bool(arm_master_enabled(state));
    bool routed_jtag = state->debug_protocol == PROBE_DEBUG_JTAG_ONLY;
    const char *jtag = json_bool(arm_master_enabled(state) ? (!state->runtime_pinout ||
                     (state->debug_interfaces & PROBE_DEBUG_JTAG)) : routed_jtag && (state->debug_interfaces & PROBE_DEBUG_MASTER));
    bool ardulink = state->debug_protocol == PROBE_DEBUG_WCH && (state->debug_interfaces & PROBE_DEBUG_ARDULINK);
    bool motion_diagnostics = state->motion_command != NULL;
    bool dap = PROBE_PROFILE_CONNECTED && (!state->runtime_pinout ||
        (state->debug_protocol == PROBE_DEBUG_ARM && (state->debug_interfaces & PROBE_DEBUG_DAP)));
    memcpy(data, capabilities, sizeof capabilities - 1);
    size_t size = sizeof capabilities - 1;
    data[size] = 0;
    const struct {
        const char *key;
        const char *value;
    } fields[] = {{",\"swd\":", swd},
                  {",\"swdBatch\":", swd},
                  {",\"swdStats\":", swd},
                  {",\"swdPioClock\":", swd},
                  {",\"swdAdaptiveClock\":", swd},
                  {",\"jtag\":", jtag},
                  {",\"jtagPioClock\":", jtag},
#if PROBE_HIL_EXPERIMENTAL
                  {",\"hil\":", "true"},
#else
                  {",\"hil\":", "false"},
#endif
                  {",\"wchSwio\":", json_bool(wch_master_enabled(state))},
                  {",\"wchSwioArdulink\":", json_bool(ardulink)},
                  {state->rvswd_command && state->debug_protocol == PROBE_DEBUG_WCH_RVSWD && (state->debug_interfaces & PROBE_DEBUG_MASTER) ? ",\"wchRvswd\":true" : "", ""},
                  {state->icp_command && state->debug_protocol == PROBE_DEBUG_NUVOTON_ICP ? ",\"nuvotonIcp\":true,\"nuvotonOcd\":true" : "", ""},
                  {",\"fixturePolicy\":", json_bool(state->save_fixture != NULL)},
                  {",\"cmsisDapSwd\":", json_bool(dap)},
                  {routed_jtag && (state->debug_interfaces & PROBE_DEBUG_DAP) ? ",\"cmsisDapJtag\":true" : "", ""},
                  {",\"wideGpio\":", json_bool(state->runtime_pinout)},
                  {",\"uartTunnel\":", json_bool(state->uart_enabled)},
                  {motion_diagnostics ? ",\"stepDirQuadratureDiagnostics\":true,\"stepDirQuadratureMacroGrant\":true" : "", ""},
                  {"}", ""}};
    for (size_t index = 0; index < sizeof fields / sizeof fields[0]; ++index) {
        if (!append_capability_text(data, &size, fields[index].key) ||
            !append_capability_text(data, &size, fields[index].value)) return 0;
    }
    return (uint32_t)size;
}


static uint32_t pinout_mask(const uint8_t *data) {
    bool ended = false;
    if (!data[0]) return 0;
    for (size_t index = 0; index < PINOUT_NAME_BYTES; ++index) {
        uint8_t character = data[index];
        if (!character) ended = true;
        else if (ended || !((character >= 'a' && character <= 'z') ||
                           (character >= '0' && character <= '9') || character == '-')) return 0;
    }
    if (!ended) return 0;
    const uint8_t *pins = data + PINOUT_NAME_BYTES;
    uint32_t mask = 0;
    for (size_t index = 0; index < PINOUT_CHANNELS; ++index) {
        uint16_t target = probe_get16(pins + 2 * index);
        if (!target) continue;
        for (size_t earlier = 0; earlier < index; ++earlier) {
            if (target == probe_get16(pins + 2 * earlier)) return 0;
        }
        mask |= 1u << index;
    }
    return mask;
}

static size_t PROBE_TIME_CRITICAL(fixture_snapshot)(const probe_state *state, uint8_t *data) {
    data[0] = 2;
    data[1] = state->debug_protocol;
    data[2] = state->debug_interfaces;
    data[3] = state->pinout_swdio;
    data[4] = state->pinout_swclk;
    data[5] = state->uart_enabled ? state->uart_tx : PROBE_NO_PIN;
    data[6] = state->uart_enabled ? state->uart_rx : PROBE_NO_PIN;
    if (state->debug_protocol == PROBE_DEBUG_JTAG_ONLY) memcpy(data + 3, state->jtag_pins, 4);
    data[7] = state->debug_protocol == PROBE_DEBUG_NUVOTON_ICP ? state->pinout_reset : 0;
    probe_put32(data + 8, state->pinout_outputs);
    memcpy(data + 12, state->pinout, PINOUT_BYTES);
    memcpy(data + PROBE_FIXTURE_HEADER_BYTES, state->receiver_policy, state->receiver_policy_size);
    return PROBE_FIXTURE_HEADER_BYTES + state->receiver_policy_size;
}

static bool configure_fixture_routes(probe_state *state, const uint8_t *data, size_t size) {
    bool arm = data[1] == PROBE_DEBUG_ARM;
    bool icp = data[1] == PROBE_DEBUG_NUVOTON_ICP;
    bool rvswd = data[1] == PROBE_DEBUG_WCH_RVSWD;
    bool wch = data[1] == PROBE_DEBUG_WCH;
    const uint8_t *pinout = data + 12;
    size_t policy_size = size - PROBE_FIXTURE_HEADER_BYTES;
    if (policy_size || state->set_receiver_policy) {
        if (!state->set_receiver_policy ||
            !state->set_receiver_policy(data + PROBE_FIXTURE_HEADER_BYTES, policy_size,
                                        pinout + PINOUT_NAME_BYTES)) return false;
    }
    uint8_t dio = (arm || icp || rvswd || wch) ? data[3] : 16;
    uint8_t clk = (arm || icp || rvswd) ? data[4] : (dio == 17 ? 16 : 17);
    return state->pinout_routes(dio, clk, probe_get32(data + 8),
        arm ? (pinout + PINOUT_NAME_BYTES) : NULL);
}

static uint16_t PROBE_TIME_CRITICAL(apply_fixture)(probe_state *state, const uint8_t *data, size_t size, bool persist) {
    if (!state->runtime_pinout || !state->pinout_routes) return STATUS_UNSUPPORTED;
    if (!data || size < PROBE_FIXTURE_V1_HEADER_BYTES) return STATUS_INVALID;
    static uint8_t upgraded[PROBE_FIXTURE_MAX_BYTES];
    if (data[0] == 1) {
        size_t policy_size = size - PROBE_FIXTURE_V1_HEADER_BYTES;
        if (data[1] == PROBE_DEBUG_NUVOTON_ICP || data[1] == PROBE_DEBUG_JTAG_ONLY ||
            data[5] || policy_size > PROBE_RECEIVER_POLICY_BYTES) return STATUS_INVALID;
        memcpy(upgraded, data, 5);
        upgraded[0] = 2;
        upgraded[5] = upgraded[6] = PROBE_NO_PIN;
        upgraded[7] = 0;
        probe_put32(upgraded + 8, probe_get16(data + 6));
        memcpy(upgraded + 12, data + 8, PINOUT_LEGACY_BYTES);
        memset(upgraded + 12 + PINOUT_LEGACY_BYTES, 0, PINOUT_BYTES - PINOUT_LEGACY_BYTES);
        memcpy(upgraded + PROBE_FIXTURE_HEADER_BYTES, data + PROBE_FIXTURE_V1_HEADER_BYTES, policy_size);
        data = upgraded;
        size = PROBE_FIXTURE_HEADER_BYTES + policy_size;
    }
    if (size < PROBE_FIXTURE_HEADER_BYTES || size > PROBE_FIXTURE_MAX_BYTES || data[0] != 2 ||
        (data[1] != PROBE_DEBUG_NUVOTON_ICP && data[7]))
        return STATUS_INVALID;

    static const uint8_t empty_pinout[PINOUT_BYTES];
    uint32_t mask = pinout_mask(data + 12);
    uint32_t outputs = probe_get32(data + 8);
    uint8_t protocol = data[1], interfaces = data[2], dio = data[3], clock = data[4];
    uint8_t reset = data[7];
    uint8_t uart_tx = data[5], uart_rx = data[6];
    bool jtag_only = protocol == PROBE_DEBUG_JTAG_ONLY;
    bool uart_enabled = !jtag_only && (uart_tx != PROBE_NO_PIN || uart_rx != PROBE_NO_PIN);
    size_t policy_size = size - PROBE_FIXTURE_HEADER_BYTES;
    if ((!mask && memcmp(data + 12, empty_pinout, PINOUT_BYTES)) || (outputs & ~mask) ||
        (policy_size && !mask)) return STATUS_INVALID;

    if (protocol == PROBE_DEBUG_ARM) {
        if ((interfaces & ~(PROBE_DEBUG_MASTER | PROBE_DEBUG_DAP | PROBE_DEBUG_JTAG)) ||
            !(interfaces & (PROBE_DEBUG_MASTER | PROBE_DEBUG_DAP)) || dio > 17 || clock > 17 ||
            dio == clock || (((1u << dio) | (1u << clock)) & mask) ||
            (outputs && !(interfaces & PROBE_DEBUG_MASTER))) return STATUS_INVALID;
    } else if (protocol == PROBE_DEBUG_WCH) {
        if (!(interfaces & (PROBE_DEBUG_MASTER | PROBE_DEBUG_ARDULINK)) ||
            (interfaces & ~(PROBE_DEBUG_MASTER | PROBE_DEBUG_ARDULINK)) || !state->swio_command ||
            dio > 17 || ((1u << dio) & mask) || clock != PROBE_NO_PIN || policy_size)
            return STATUS_INVALID;
    } else if (protocol == PROBE_DEBUG_WCH_RVSWD) {
        if (!state->rvswd_command || interfaces != PROBE_DEBUG_MASTER || dio > 17 || clock > 17 ||
            dio == clock || (((1u << dio) | (1u << clock)) & mask) || policy_size)
            return STATUS_INVALID;
    } else if (protocol == PROBE_DEBUG_NUVOTON_ICP) {
        if (!state->icp_command || interfaces != PROBE_DEBUG_MASTER || dio > 17 || clock > 17 || reset > 17 || dio == clock ||
            dio == reset || clock == reset || policy_size)
            return STATUS_INVALID;
    } else if (jtag_only) {
        if (!state->jtag_routes || !(interfaces & PROBE_DEBUG_JTAG) ||
            !(interfaces & (PROBE_DEBUG_MASTER | PROBE_DEBUG_DAP)) ||
            (interfaces & ~(PROBE_DEBUG_MASTER | PROBE_DEBUG_DAP | PROBE_DEBUG_JTAG)) || outputs || policy_size)
            return STATUS_INVALID;
        uint32_t used = mask;
        for (unsigned i = 3; i <= 6; ++i) {
            if (data[i] >= PROBE_BOARD_DATA_GPIO_COUNT || (used & (1u << data[i]))) return STATUS_INVALID;
            used |= 1u << data[i];
        }
    } else if (protocol != PROBE_DEBUG_NONE || interfaces || dio != PROBE_NO_PIN || clock != PROBE_NO_PIN || policy_size)
        return STATUS_INVALID;

    uint32_t debug_pins = dio == PROBE_NO_PIN ? 0 : 1u << dio;
    if (clock != PROBE_NO_PIN) debug_pins |= 1u << clock;
    if (protocol == PROBE_DEBUG_NUVOTON_ICP) debug_pins |= 1u << reset;
    if (!jtag_only && (interfaces & PROBE_DEBUG_JTAG)) debug_pins |= UINT32_C(0xf0000);
    if ((debug_pins & mask) || (uart_enabled &&
        (!board_tunnel_pair(uart_tx, uart_rx) || (interfaces & PROBE_DEBUG_ARDULINK) ||
         (((1u << uart_tx) | (1u << uart_rx)) & (debug_pins | mask))))) return STATUS_INVALID;

    static uint8_t previous[PROBE_FIXTURE_MAX_BYTES];
    size_t previous_size = fixture_snapshot(state, previous);
    bool changed = size != previous_size || memcmp(data, previous, size);
    if (!configure_fixture_routes(state, data, size)) {
        configure_fixture_routes(state, previous, previous_size);
        return STATUS_INVALID;
    }
    if (persist && changed && state->save_fixture && !state->save_fixture(data, size)) {
        configure_fixture_routes(state, previous, previous_size);
        return STATUS_FIXTURE_STORAGE;
    }
    if (!changed) return 0;
    if (state->jtag_routes) state->jtag_routes(jtag_only ? data + 3 : NULL);
    if (jtag_only) memcpy(state->jtag_pins, data + 3, 4);

    state->debug_protocol = protocol;
    state->debug_interfaces = interfaces;
    state->pinout_swdio = jtag_only ? PROBE_NO_PIN : dio;
    state->pinout_swclk = jtag_only ? PROBE_NO_PIN : clock;
    state->pinout_reset = reset;
    state->pinout_mask = mask;
    state->pinout_outputs = outputs;
    state->uart_enabled = uart_enabled;
    state->uart_tx = jtag_only ? PROBE_NO_PIN : uart_tx;
    state->uart_rx = jtag_only ? PROBE_NO_PIN : uart_rx;
    memcpy(state->pinout, data + 12, PINOUT_BYTES);
    memcpy(state->receiver_policy, data + PROBE_FIXTURE_HEADER_BYTES, policy_size);
    state->receiver_policy_size = (uint16_t)policy_size;
    ++state->pinout_revision;
    ++state->receiver_revision;
    return 0;
}

bool probe_fixture_restore(probe_state *state, const uint8_t *data, size_t size) {
    return apply_fixture(state, data, size, false) == 0;
}

static bool fixture_idle(const probe_state *state) {
    if (state->session.mode != PROBE_REPLAY || state->session.stopped || state->session.dap_owned) return false;
    for (size_t i = 0; i < PROBE_RESOURCE_SLOTS; ++i)
        if (state->session.resources.driver[i] || state->session.resources.observers[i]) return false;
    return true;
}

static uint32_t fixture_debug_pins(const probe_state *state) {
    uint32_t pins = state->pinout_swdio < 32 ? 1u << state->pinout_swdio : 0;
    if (state->pinout_swclk < 32) pins |= 1u << state->pinout_swclk;
    if (state->debug_protocol == PROBE_DEBUG_NUVOTON_ICP && state->pinout_reset < 32) pins |= 1u << state->pinout_reset;
    return pins;
}

static bool capture_outside_pinout(const probe_packet *request, uint32_t mask) {
    if (request->command == CMD_STREAM_START) {
        return request->size == 9 ? (probe_get32(request->payload + 4) & ~mask) != 0 :
               request->size == 7 && (probe_get16(request->payload + 4) & ~mask) != 0;
    }
    if (request->command == CMD_CAPTURE_START && request->size == 13) {
        uint8_t mode = request->payload[10], pin = request->payload[11];
        return (probe_get32(request->payload + 6) & ~mask) != 0 ||
            ((mode == 1 || mode == 2) && pin < PINOUT_CHANNELS && !(mask & (1u << pin)));
    }
    if (request->command != CMD_CAPTURE_START || (request->size != 10 && request->size != 11)) return false;
    uint8_t mode = request->payload[8], trigger = request->payload[9];
    return (probe_get16(request->payload + 6) & ~mask) != 0 ||
           ((mode == 1 || mode == 2) && trigger < PINOUT_CHANNELS && !(mask & (1u << trigger)));
}

static void put_time(uint8_t *data, uint64_t time) {
    probe_put32(data, (uint32_t)time);
    probe_put32(data + 4, (uint32_t)(time >> 32));
}

void PROBE_TIME_CRITICAL(probe_release_state)(probe_state *state) {
    if (state->cnc_cancel) state->cnc_cancel();
    if (state->stimulus_cancel) state->stimulus_cancel();
    if (state->gpio_lease.session) probe_gpio_release(&state->gpio_lease);
    if (state->quiesce) state->quiesce(&state->session.resources);
    probe_timing_cancel(&state->timing);
    if (state->macro_active && state->macro_active()) probe_release_preserving_resources(&state->session);
    else probe_release(&state->session);
}

bool probe_expire_state(probe_state *state, uint64_t now) {
    if (!probe_deadline_reached(&state->session, now)) return false;
    probe_release_state(state);
    ++state->expiries;
    return true;
}

void PROBE_TIME_CRITICAL(probe_emergency)(probe_state *state) {
    if (!state->session.stopped) {
        ++state->stops;
    }
    probe_release_state(state);
    state->session.stopped = true;
}

static bool allowed_during_cnc(uint16_t command) {
    switch (command) {
        case CMD_CNC_STATUS: case CMD_CNC_READ: case CMD_CNC_STOP:
        case CMD_KEEPALIVE: case CMD_RELEASE: case CMD_STOP:
            return true;
        default: return false;
    }
}

static bool allowed_during_stimulus(uint16_t command) {
    switch (command) {
        case CMD_INFO: case CMD_CAPABILITIES: case CMD_DIAGNOSTICS: case CMD_ECHO:
        case CMD_PLATFORM_REPORT: case CMD_CPU_ACTIVITY: case CMD_GPIO_STATUS: case CMD_GPIO_SNAPSHOT:
        case CMD_SWD_STATS:
        case CMD_CAPTURE_START: case CMD_CAPTURE_STATUS: case CMD_CAPTURE_READ: case CMD_CAPTURE_CANCEL:
        case CMD_CAPTURE_PACKED_READ: case CMD_CAPTURE_LIMITS: case CMD_CAPTURE_RLE_READ:
        case CMD_STREAM_START: case CMD_STREAM_STATUS: case CMD_STREAM_READ: case CMD_STREAM_CANCEL:
        case CMD_STIMULUS_STATUS: case CMD_STIMULUS_CANCEL:
        case CMD_STIMULUS_LIMITS:
        case CMD_KEEPALIVE: case CMD_RELEASE: case CMD_STOP:
            return true;
        default: return false;
    }
}

static bool allowed_in_recovery(uint16_t command) {
    switch (command) {
        case CMD_INFO: case CMD_CAPABILITIES: case CMD_NEGOTIATE: case CMD_DIAGNOSTICS:
        case CMD_GPIO_STATUS: case CMD_RECOVERY_STATUS: case CMD_BOOTSEL: case CMD_REBOOT:
            return true;
        default:
            return false;
    }
}

// Exact snapshot for compare-and-apply. Revisions detect replacement with
// identical data. This is a freshness check, never an output grant.
static uint32_t route_environment(const probe_state *s, uint8_t *out) {
    bool wide = s->pinout_mask >> PINOUT_LEGACY_CHANNELS;
    probe_put16(out, wide ? 2 : 1);
    probe_put16(out + 2, s->receiver_policy_size);
    probe_put32(out + 4, s->pinout_revision);
    probe_put32(out + 8, s->receiver_revision);
    probe_put32(out + 12, probe_crc32((const uint8_t *)info, sizeof info - 1));
    size_t base = wide ? 24 : 20;
    size_t pinout_size = wide ? PINOUT_BYTES : PINOUT_LEGACY_BYTES;
    if (wide) {
        probe_put32(out + 16, s->pinout_mask);
        probe_put32(out + 20, s->pinout_outputs);
    } else {
        probe_put16(out + 16, (uint16_t)s->pinout_mask);
        probe_put16(out + 18, (uint16_t)s->pinout_outputs);
    }
    out[base] = s->pinout_swdio;
    out[base + 1] = s->pinout_swclk;
    out[base + 2] = s->session.mode == PROBE_COOPERATIVE;
    out[base + 3] = 0;
    memcpy(out + base + 4, s->pinout, pinout_size);
    size_t receiver_offset = base + 4 + pinout_size;
    memcpy(out + receiver_offset, s->receiver_policy, s->receiver_policy_size);
    return (uint32_t)(receiver_offset + s->receiver_policy_size);
}

void PROBE_TIME_CRITICAL(probe_dispatch)(probe_state *state, const probe_packet *request, probe_reply *reply,
                    uint64_t now) {
    _Static_assert(sizeof(info) - 1 <= PROBE_MAX_PAYLOAD, "info exceeds protocol payload");
    _Static_assert(sizeof(capabilities) - 1 <= PROBE_MAX_PAYLOAD, "capabilities exceed protocol payload");
    _Static_assert(2 + 16 * PROBE_TIMING_LIMIT <= sizeof(reply->data), "timing read exceeds reply buffer");
    probe_session *session = &state->session;
    reply->packet = (probe_packet){PROBE_VERSION, PROBE_RESPONSE, request->command, request->id, 0, NULL};
    reply->self_test = false;
    reply->enter_bootsel = false;
    reply->reboot = false;
    uint16_t status = 0;
    probe_packet inner;
    if (request->command == CMD_MODULE_ROUTE_BOUND && request->payload &&
        request->size >= 2 && request->size <= PROBE_MAX_PAYLOAD) {
        uint16_t command = probe_get16(request->payload);
        uint32_t bytes = route_environment(state,reply->data);
        if (!state->runtime_pinout || request->size <= bytes + 2 ||
            (command != CMD_MACRO_V3_START && command != CMD_MODULE_REBIND &&
             command != CMD_MODULE_ROUTE_PREPARE)) status = STATUS_INVALID;
        else if (memcmp(reply->data,request->payload+2,bytes)) status = STATUS_CONFLICT;
        else {
            inner = *request;
            inner.command = command;
            inner.size -= bytes+2;
            inner.payload += bytes+2;
            request = &inner;
        }
    }
    if (status) {
        // A stale or malformed envelope must never reach normal dispatch.
    } else if (request->flags || !request->id || request->size > PROBE_MAX_PAYLOAD || (request->size && !request->payload)) {
        status = STATUS_INVALID;
    } else if (request->version != PROBE_VERSION) {
        status = STATUS_VERSION;
    } else if (state->recovery_only && !allowed_in_recovery(request->command)) {
        status = STATUS_DENIED;
    } else if (session->dap_owned && (request->command == CMD_BOOTSEL || request->command == CMD_REBOOT || request->command == CMD_RELEASE ||
                request->command == CMD_RECOVER || request->command == CMD_KEEPALIVE)) {
        status = STATUS_CONFLICT;
    } else if (state->stimulus_active && state->stimulus_active() && !allowed_during_stimulus(request->command)) {
        status = STATUS_CONFLICT;
    } else if (state->cnc_active && state->cnc_active() && !allowed_during_cnc(request->command)) {
        status = STATUS_CONFLICT;
    } else if (state->motion_active && state->motion_active() &&
               (request->command < CMD_MOTION_LINK || request->command > CMD_MOTION_BRIDGE_READ) &&
               request->command != CMD_STOP && request->command != CMD_RELEASE && request->command != CMD_KEEPALIVE &&
               (request->command < CMD_CAPTURE_START || request->command > CMD_CAPTURE_RLE_READ) &&
               (request->command < CMD_STREAM_START || request->command > CMD_STREAM_CANCEL)) {
        status = STATUS_CONFLICT;
    } else if (state->macro_active && state->macro_active() &&
               (request->command < CMD_MACRO_INFO || request->command > CMD_MACRO_UNLOAD) &&
               (request->command < CMD_MACRO_V3_CAPS || request->command > CMD_MODULE_ROUTE_ENV) &&
               request->command != CMD_INFO && request->command != CMD_CAPABILITIES &&
               request->command != CMD_STOP && request->command != CMD_RELEASE && request->command != CMD_KEEPALIVE) {
        status = STATUS_CONFLICT;
    } else {
        ++state->requests;
        switch (request->command) {
            case CMD_RECOVERY_STATUS:
                if (request->size) {
                    status = STATUS_INVALID;
                } else {
                    probe_put32(reply->data, state->reset_reason);
                    probe_put32(reply->data + 4, state->reset_progress);
                    reply->data[8] = state->recovery_only;
                    reply->packet.size = 9;
                }
                break;
            case CMD_MODULE_ROUTE_ENV:
                if (!state->runtime_pinout || !state->macro_command) status = STATUS_UNSUPPORTED;
                else if (request->size) status = STATUS_INVALID;
                else if (session->stopped || session->dap_owned ||
                         (session->mode != PROBE_OBSERVE && session->mode != PROBE_COOPERATIVE)) status = STATUS_DENIED;
                else reply->packet.size = route_environment(state,reply->data);
                break;
            case CMD_FIXTURE_GET:
                if (!state->runtime_pinout) status = STATUS_UNSUPPORTED;
                else if (request->size) status = STATUS_INVALID;
                else reply->packet.size = fixture_snapshot(state, reply->data);
                break;
            case CMD_AUTO_SWAP:
                if (request->size > 2 ||
                    (request->size >= 1 && request->payload[0] > 1) ||
                    (request->size == 2 && request->payload[1] > 1)) {
                    status = STATUS_INVALID;
                } else {
                    if (request->size == 2 && request->payload[1] == 1) {
                        if (!state->uart_enabled || !board_tunnel_pair(state->uart_rx, state->uart_tx)) {
                            status = STATUS_INVALID;
                            break;
                        }
                        if (!fixture_idle(state)) {
                            status = STATUS_CONFLICT;
                            break;
                        }
                        uint8_t tmp = state->uart_tx;
                        state->uart_tx = state->uart_rx;
                        state->uart_rx = tmp;
                        state->auto_swap_active = !state->auto_swap_active;
                        ++state->pinout_revision;
                    }
                    if (request->size >= 1) state->auto_swap_pins = request->payload[0] != 0;
                    reply->data[0] = state->auto_swap_pins ? 1u : 0u;
                    reply->data[1] = state->auto_swap_active ? 1u : 0u;
                    reply->packet.size = 2;
                }
                break;
            case CMD_OPEN_HARNESS_GRANT:
                if (!state->runtime_pinout || !state->open_harness_grant) {
                    status = STATUS_UNSUPPORTED;
                } else if (request->size == 0) {
                    state->open_harness_grant(session, 0);
                } else if (request->size != 8) {
                    status = STATUS_INVALID;
                } else {
                    uint32_t mask = probe_get32(request->payload);
                    uint32_t watchdog_ms = probe_get32(request->payload + 4);
                    if (!mask || (mask & ~state->pinout_outputs)) {
                        status = STATUS_INVALID;
                    } else if (!probe_authorize_swd(session, watchdog_ms, now)) {
                        status = STATUS_DENIED;
                    } else if (!state->open_harness_grant(session, mask)) {
                        probe_release_state(state);
                        status = STATUS_CONFLICT;
                    }
                }
                break;
            case CMD_PINOUT_SET:
            case CMD_PINOUT_GET:
            case CMD_PINOUT_ROUTES_SET:
            case CMD_PINOUT_ROUTES_GET:
            case CMD_RECEIVER_POLICY_SET:
            case CMD_RECEIVER_POLICY_GET:
            case CMD_FIXTURE_SET: {
                uint16_t command = request->command;
                if (!state->runtime_pinout) status = STATUS_UNSUPPORTED;
                else if (command == CMD_PINOUT_GET || command == CMD_PINOUT_ROUTES_GET ||
                         command == CMD_RECEIVER_POLICY_GET) {
                    if (request->size) status = STATUS_INVALID;
                    else if (command == CMD_PINOUT_GET && state->pinout_mask) {
                        reply->packet.size = state->pinout_mask >> PINOUT_LEGACY_CHANNELS ? PINOUT_BYTES : PINOUT_LEGACY_BYTES;
                        memcpy(reply->data, state->pinout, reply->packet.size);
                    } else if (command == CMD_PINOUT_ROUTES_GET) {
                        reply->data[0] = state->pinout_swdio;
                        reply->data[1] = state->pinout_swclk;
                        probe_put32(reply->data + 2, state->pinout_outputs);
                        reply->packet.size = state->pinout_outputs >> PINOUT_LEGACY_CHANNELS ? 6 : 4;
                    } else if (command == CMD_RECEIVER_POLICY_GET) {
                        memcpy(reply->data, state->receiver_policy, state->receiver_policy_size);
                        reply->packet.size = state->receiver_policy_size;
                    }
                } else if (!fixture_idle(state)) status = STATUS_CONFLICT;
                else if (command == CMD_FIXTURE_SET) {
                    status = apply_fixture(state, request->payload, request->size, true);
                } else {
                    size_t size = fixture_snapshot(state, reply->data);
                    if (command == CMD_PINOUT_SET) {
                        if (request->size != PINOUT_BYTES && request->size != PINOUT_LEGACY_BYTES) {
                            status = STATUS_INVALID;
                            break;
                        }
                        memset(reply->data + 12, 0, PINOUT_BYTES);
                        memcpy(reply->data + 12, request->payload, request->size);
                        if (!pinout_mask(reply->data + 12)) {
                            status = STATUS_INVALID;
                            break;
                        }
                        probe_put32(reply->data + 8, 0);
                        size = PROBE_FIXTURE_HEADER_BYTES;
                    } else if (command == CMD_PINOUT_ROUTES_SET) {
                        if (state->debug_protocol != PROBE_DEBUG_ARM || (request->size != 4 && request->size != 6)) {
                            status = STATUS_INVALID;
                            break;
                        }
                        reply->data[3] = request->payload[0];
                        reply->data[4] = request->payload[1];
                        probe_put32(reply->data + 8, request->size == 6 ? probe_get32(request->payload + 2) : probe_get16(request->payload + 2));
                    } else {
                        if (state->pinout_outputs || request->size > PROBE_RECEIVER_POLICY_BYTES) {
                            status = STATUS_INVALID;
                            break;
                        }
                        if (request->size)
                            memcpy(reply->data + PROBE_FIXTURE_HEADER_BYTES, request->payload, request->size);
                        size = PROBE_FIXTURE_HEADER_BYTES + request->size;
                    }
                    status = apply_fixture(state, reply->data, size, true);
                }
                break;
            }
            case CMD_BOOTSEL:
                if (request->size != 7 || memcmp(request->payload, "BOOTSEL", 7)) {
                    status = STATUS_INVALID;
                } else {
                    probe_release_state(state);
                    reply->enter_bootsel = true;
                }
                break;
            case CMD_REBOOT:
                if (request->size) status = STATUS_INVALID;
                else {
                    probe_release_state(state);
                    reply->reboot = true;
                }
                break;
            case CMD_INFO:
            case CMD_CAPABILITIES:
                if (request->size) {
                    status = STATUS_INVALID;
                } else if (request->command == CMD_INFO) {
                    reply->packet.payload = (const uint8_t *)info;
                    reply->packet.size = sizeof(info) - 1;
                } else {
                    reply->packet.size = write_capabilities(state, reply->data);
                    if (!reply->packet.size) status = STATUS_INVALID;
                }
                break;
            case CMD_NEGOTIATE:
                if (request->size != 2 || request->payload[0] > request->payload[1]) {
                    status = STATUS_INVALID;
                } else if (request->payload[0] > PROBE_VERSION || request->payload[1] < PROBE_VERSION) {
                    status = STATUS_VERSION;
                } else {
                    reply->data[0] = PROBE_VERSION;
                    probe_put16(reply->data + 1, PROBE_MAX_PAYLOAD);
                    reply->packet.size = 3;
                }
                break;
            case CMD_SELF_TEST:
                if (request->size) {
                    status = STATUS_INVALID;
                } else if (session->stopped) {
                    status = STATUS_DENIED;
                } else {
                    reply->self_test = true;
                }
                break;
            case CMD_DIAGNOSTICS:
                if (request->size) {
                    status = STATUS_INVALID;
                    break;
                }
                probe_put32(reply->data, state->bad_frames);
                probe_put32(reply->data + 4, state->requests);
                probe_put32(reply->data + 8, state->stops);
                probe_put32(reply->data + 12, state->expiries);
                reply->data[16] = session->mode;
                reply->data[17] = session->loopback;
                reply->data[18] = session->stopped;
                reply->packet.size = 19;
                break;
            case CMD_ECHO:
                reply->packet.payload = request->payload;
                reply->packet.size = request->size;
                break;
            case CMD_INTERNAL_TEST: {
                if (request->size != 1 || request->payload[0] > 68) {
                    status = STATUS_INVALID;
                } else if (session->stopped) {
                    status = STATUS_DENIED;
                } else if (PROBE_PROFILE_CONNECTED && request->payload[0] != 0) {
                    status = STATUS_DENIED;
                } else if (!state->internal_test) {
                    status = STATUS_UNSUPPORTED;
                } else {
                    uint32_t detail = 0;
                    reply->data[0] = state->internal_test(&session->resources, request->payload[0], &detail);
                    probe_put32(reply->data + 1, detail);
                    reply->packet.size = 5;
                }
                break;
            }
            case CMD_GPIO_DRIVE_BATCH:
                if (!state->gpio_drive_batch) {
                    status = STATUS_UNSUPPORTED;
                } else if (!probe_gpio_service(&state->gpio_lease, now)) {
                    status = STATUS_DENIED;
                } else {
                    status = state->gpio_drive_batch(&state->gpio_lease, request);
                }
                break;
            case CMD_STIMULUS_HOLD_LOW:
            case CMD_STIMULUS_START:
            case CMD_STIMULUS_STATUS:
            case CMD_STIMULUS_CANCEL:
            case CMD_STIMULUS_TICKS:
            case CMD_STIMULUS_LIMITS:
                if (!state->stimulus_command) {
                    status = STATUS_UNSUPPORTED;
                } else {
                    status = state->stimulus_command(&state->gpio_lease, request, reply->data, &reply->packet.size);
                }
                break;
            case CMD_CNC_START: case CMD_CNC_STATUS: case CMD_CNC_READ: case CMD_CNC_STOP:
                if (!state->cnc_command) status = STATUS_UNSUPPORTED;
                else status = state->cnc_command(&state->gpio_lease, request, reply->data, &reply->packet.size);
                break;
            case CMD_PLATFORM_REPORT:
            case CMD_CPU_ACTIVITY: {
                size_t (*report)(uint8_t *) = request->command == CMD_CPU_ACTIVITY ?
                    state->cpu_activity : state->platform_report;
                if (request->size) {
                    status = STATUS_INVALID;
                } else if (!report) {
                    status = STATUS_UNSUPPORTED;
                } else {
                    reply->packet.size = report(reply->data);
                }
                break;
            }
            case CMD_SAMPLE_INPUTS: {
                enum { SAMPLE_OWNER = 21 };
                uint32_t mask = request->size == 4 ? probe_get32(request->payload) : 0;
                if (!mask || (mask & ~PROBE_BOARD_DATA_GPIO_MASK)) {
                    status = STATUS_INVALID;
                } else if (!state->sample_inputs) {
                    status = STATUS_UNSUPPORTED;
                } else if (!state->runtime_pinout || (mask & ~state->pinout_mask) ||
                           (mask & (state->pinout_outputs | fixture_debug_pins(state))) ||
                           session->mode != PROBE_OBSERVE || session->dap_owned || session->stopped ||
                           probe_deadline_reached(session, now)) {
                    status = STATUS_DENIED;
                } else {
                    probe_claim claims[PROBE_BOARD_DATA_GPIO_COUNT];
                    size_t count = 0;
                    for (unsigned pin = 0; pin < PROBE_BOARD_DATA_GPIO_COUNT; ++pin) {
                        if (mask & (1u << pin)) claims[count++] = (probe_claim){RES_GPIO, pin, true};
                    }
                    if (!probe_claim_resources(&session->resources, SAMPLE_OWNER, claims, count)) {
                        status = STATUS_CONFLICT;
                        break;
                    }
                    uint32_t levels;
                    if (state->sample_inputs(mask, &levels)) {
                        probe_put32(reply->data, levels & mask);
                        reply->packet.size = 4;
                    } else status = STATUS_DENIED;
                    probe_release_resources(&session->resources, SAMPLE_OWNER);
                }
                break;
            }
            case CMD_UART_RESET: {
                enum { RESET_OWNER = 21 };
                if (!state->uart_reset) {
                    status = STATUS_UNSUPPORTED;
                    break;
                }
                if (request->size < 3 || request->size > 11 || request->payload[0] >= PROBE_BOARD_DATA_GPIO_COUNT ||
                    probe_get16(request->payload + 1) > 10000) {
                    status = STATUS_INVALID;
                    break;
                }
                uint8_t pin = request->payload[0];
                if (!state->uart_enabled || state->debug_protocol != PROBE_DEBUG_NONE ||
                    !session->tunnel_owned || session->mode != PROBE_OBSERVE || session->dap_owned ||
                    state->pinout_outputs != (1u << pin) || probe_deadline_reached(session, now)) {
                    status = STATUS_DENIED;
                    break;
                }
                const probe_claim reset = {RES_GPIO, pin, true};
                if (!probe_claim_resources(&session->resources, RESET_OWNER, &reset, 1)) {
                    status = STATUS_CONFLICT;
                    break;
                }
                if (!state->uart_reset(pin, request->payload + 3, request->size - 3,
                                       probe_get16(request->payload + 1))) status = STATUS_DENIED;
                probe_release_resources(&session->resources, RESET_OWNER);
                break;
            }
            case CMD_OPEN_DRAIN_RESET: {
                enum { RESET_OWNER = 21, RESET_PIN = 15, ENABLE_PIN = 14, BOOT_PIN = 13 };
                bool loader = request->size == 2 && request->payload[1] == 1;
                uint8_t pin = request->size ? request->payload[0] : 0;
                bool icp_reset = state->debug_protocol == PROBE_DEBUG_NUVOTON_ICP;
                if ((request->size != 1 && !loader) || (icp_reset ? loader || pin > 17 :
                    (pin != RESET_PIN && pin != ENABLE_PIN) || (loader && pin != RESET_PIN))) {
                    status = STATUS_INVALID;
                    break;
                }
                const probe_claim claims[] = {{RES_GPIO, pin, true}, {RES_GPIO, BOOT_PIN, true}};
                uint32_t mask = (1u << pin) | (loader ? 1u << BOOT_PIN : 0u);
                bool allowed = icp_reset ? pin == state->pinout_reset :
                    !(mask & fixture_debug_pins(state)) &&
                    !memcmp(state->pinout, "esp01-uart", sizeof "esp01-uart") &&
                    probe_get16(state->pinout + PINOUT_NAME_BYTES + 2 * pin) == (pin == RESET_PIN ? 7 : 6) &&
                    (!loader || probe_get16(state->pinout + PINOUT_NAME_BYTES + 2 * BOOT_PIN) == 5);
                if (!state->open_drain_reset) status = STATUS_UNSUPPORTED;
                else if (session->mode != PROBE_OBSERVE || session->dap_owned || state->pinout_outputs || !allowed)
                    status = STATUS_DENIED;
                else if (!probe_claim_resources(&session->resources, RESET_OWNER, claims, loader ? 2 : 1))
                    status = STATUS_CONFLICT;
                else {
                    if (!state->open_drain_reset(pin, loader)) status = STATUS_DENIED;
                    probe_release_resources(&session->resources, RESET_OWNER);
                }
                break;
            }
            case CMD_GPIO_STATUS:
                if (request->size != 1 || request->payload[0] > 28) {
                    status = STATUS_INVALID;
                } else if (!state->gpio_status || !state->gpio_status(request->payload[0], reply->data)) {
                    status = STATUS_UNSUPPORTED;
                } else {
                    uint8_t pin = request->payload[0];
                    reply->data[2] = session->resources.driver[pin];
                    probe_put32(reply->data + 3, session->resources.observers[pin]);
                    reply->packet.size = 7;
                }
                break;
            case CMD_GPIO_RECEIVE:
            case CMD_GPIO_SNAPSHOT:
            case CMD_GPIO_RELEASE: {
                bool acquire = request->command == CMD_GPIO_RECEIVE;
                uint32_t mask = 0;
                if (acquire && request->size == 2) mask = probe_get16(request->payload);
                else if (acquire && state->runtime_pinout && request->size == 4) mask = probe_get32(request->payload);
                if ((acquire && !mask) || (!acquire && request->size)) {
                    status = STATUS_INVALID;
                } else if (acquire && state->runtime_pinout && (mask & ~state->pinout_mask)) {
                    status = STATUS_DENIED;
                } else if (!state->gpio_io) {
                    status = STATUS_UNSUPPORTED;
                } else if (session->mode != PROBE_COOPERATIVE || session->stopped || session->dap_owned ||
                           probe_deadline_reached(session, now)) {
                    status = STATUS_DENIED;
                } else if (acquire) {
                    if (!probe_gpio_acquire(&state->gpio_lease, session, state->gpio_io, mask, now)) {
                        status = STATUS_CONFLICT;
                    }
                } else if (request->command == CMD_GPIO_RELEASE) {
                    if (!probe_gpio_release(&state->gpio_lease)) status = STATUS_CONFLICT;
                } else {
                    uint32_t value;
                    if (!probe_gpio_read(&state->gpio_lease, &value, now)) {
                        status = STATUS_CONFLICT;
                    } else {
                        probe_put32(reply->data, value);
                        reply->packet.size = state->gpio_lease.mask >> PINOUT_LEGACY_CHANNELS ? 4 : 2;
                    }
                }
                break;
            }
            case CMD_AUTHORIZE:
                if (request->size != 5 || request->payload[0] > PROBE_ISOLATED) {
                    status = STATUS_INVALID;
                } else if (!probe_authorize(session, (probe_mode)request->payload[0],
                                            probe_get32(request->payload + 1), now)) {
                    status = STATUS_DENIED;
                }
                break;
            case CMD_ICP_BEGIN:
            case CMD_ICP_READ:
            case CMD_ICP_ERASE:
            case CMD_ICP_WRITE:
            case CMD_ICP_CONFIG:
            case CMD_ICP_ERASE_ALL:
            case CMD_OCD_BEGIN:
            case CMD_OCD_STATE:
            case CMD_OCD_HALT:
            case CMD_OCD_STEP:
            case CMD_OCD_RESUME:
            case CMD_OCD_READ_REGS:
            case CMD_OCD_READ_RAM:
            case CMD_OCD_WRITE_RAM:
            case CMD_OCD_WRITE_REG:
            case CMD_OCD_READ_CODE:
            case CMD_OCD_BREAKPOINT:
            case CMD_OCD_BP_MASK:
            case CMD_OCD_SET_PC: {
                bool ocd_begin = request->command == CMD_OCD_BEGIN;
                if (!state->icp_command || state->debug_protocol != PROBE_DEBUG_NUVOTON_ICP) {
                    status = STATUS_UNSUPPORTED;
                    break;
                }
                if (request->command == CMD_ICP_BEGIN || ocd_begin) {
                    if (request->size != 4 || probe_get32(request->payload) < 500) {
                        status = STATUS_INVALID;
                        break;
                    }
                    if (!fixture_idle(state) || !probe_authorize_swd(session, probe_get32(request->payload), now)) {
                        status = STATUS_DENIED;
                        break;
                    }
                } else if (session->stopped || session->mode != PROBE_COOPERATIVE || session->tunnel_owned || session->dap_owned ||
                           probe_deadline_reached(session, now)) {
                    status = STATUS_DENIED;
                    break;
                }
                status = state->icp_command(session, state->pinout_swdio, state->pinout_swclk, state->pinout_reset, request, reply->data,
                                            &reply->packet.size);
                if (request->command == CMD_ICP_BEGIN && status == STATUS_ICP_NO_RESPONSE &&
                    state->auto_swap_pins && state->pinout_swdio != state->pinout_swclk) {
                    uint8_t old_dio = state->pinout_swdio, old_clk = state->pinout_swclk;
                    state->pinout_swdio = old_clk;
                    state->pinout_swclk = old_dio;
                    reply->packet.size = 0;
                    status = state->icp_command(session, state->pinout_swdio, state->pinout_swclk, state->pinout_reset, request, reply->data,
                                                &reply->packet.size);
                    if (!status) {
                        state->auto_swap_active = !state->auto_swap_active;
                        ++state->pinout_revision;
                    } else {
                        state->pinout_swdio = old_dio;
                        state->pinout_swclk = old_clk;
                    }
                }
                if (((request->command == CMD_ICP_BEGIN || ocd_begin) && status) || status == STATUS_ICP_VERIFY ||
                    (request->command >= CMD_OCD_BEGIN && status == STATUS_ICP_NO_RESPONSE) ||
                    (!status && (request->command == CMD_ICP_CONFIG || request->command == CMD_ICP_ERASE_ALL)))
                    probe_release_state(state);
                else if (!status)
                    probe_renew(session, now);
                break;
            }
            case CMD_SWIO_BEGIN:
            case CMD_SWIO_TRANSFER:
                if (!state->swio_command || !wch_master_enabled(state)) status = STATUS_UNSUPPORTED;
                else if (request->command == CMD_SWIO_BEGIN) {
                    if (request->size != 4) status = STATUS_INVALID;
                    else if (session->dap_owned || !probe_authorize_swd(session, probe_get32(request->payload), now)) {
                        status = STATUS_DENIED;
                    } else {
                        status = state->swio_command(session, state->pinout_swdio, request, reply->data, &reply->packet.size);
                        if (status) probe_release_state(state);
                    }
                } else if ((request->size != 1 && request->size != 5) || request->payload[0] > 0x7f) {
                    status = STATUS_INVALID;
                } else if (session->stopped || session->dap_owned || session->tunnel_owned ||
                           session->mode != PROBE_COOPERATIVE ||
                           probe_deadline_reached(session, now)) {
                    status = STATUS_DENIED;
                } else {
                    status = state->swio_command(session, state->pinout_swdio, request, reply->data, &reply->packet.size);
                    if (status == STATUS_SWIO_TIMEOUT) probe_release_state(state);
                }
                break;
            case CMD_RVSWD_BEGIN:
            case CMD_RVSWD_TRANSFER:
            case CMD_RVSWD_BATCH:
                if (!state->rvswd_command || state->debug_protocol != PROBE_DEBUG_WCH_RVSWD ||
                    !(state->debug_interfaces & PROBE_DEBUG_MASTER)) status = STATUS_UNSUPPORTED;
                else if (request->command == CMD_RVSWD_BEGIN) {
                    if (request->size != 4) status = STATUS_INVALID;
                    else if (session->dap_owned || !probe_authorize_swd(session, probe_get32(request->payload), now)) {
                        status = STATUS_DENIED;
                    } else {
                        status = state->rvswd_command(session, state->pinout_swdio, state->pinout_swclk, request, reply->data, &reply->packet.size);
                        if ((status == STATUS_SWIO_NO_RESPONSE || status == STATUS_SWIO_TIMEOUT) &&
                            state->auto_swap_pins && state->pinout_swdio != state->pinout_swclk) {
                            uint8_t old_dio = state->pinout_swdio, old_clk = state->pinout_swclk;
                            state->pinout_swdio = old_clk;
                            state->pinout_swclk = old_dio;
                            reply->packet.size = 0;
                            status = state->rvswd_command(session, state->pinout_swdio, state->pinout_swclk, request, reply->data, &reply->packet.size);
                            if (!status) {
                                state->auto_swap_active = !state->auto_swap_active;
                                ++state->pinout_revision;
                            } else {
                                state->pinout_swdio = old_dio;
                                state->pinout_swclk = old_clk;
                            }
                        }
                        if (status) probe_release_state(state);
                    }
                } else if (request->command == CMD_RVSWD_TRANSFER &&
                           ((request->size != 1 && request->size != 5) || request->payload[0] > 0x7f)) {
                    status = STATUS_INVALID;
                } else if (request->command == CMD_RVSWD_BATCH && request->size == 0) {
                    status = STATUS_INVALID;
                } else if (session->stopped || session->dap_owned || session->tunnel_owned ||
                           session->mode != PROBE_COOPERATIVE ||
                           probe_deadline_reached(session, now)) {
                    status = STATUS_DENIED;
                } else {
                    status = state->rvswd_command(session, state->pinout_swdio, state->pinout_swclk, request, reply->data, &reply->packet.size);
                    if (status == STATUS_SWIO_TIMEOUT) probe_release_state(state);
                }
                break;
            case CMD_SWD_BEGIN:
            case CMD_JTAG_BEGIN:
                if (request->command == CMD_JTAG_BEGIN && state->runtime_pinout &&
                    (!(state->debug_interfaces & PROBE_DEBUG_JTAG) ||
                     !(state->debug_interfaces & PROBE_DEBUG_MASTER))) status = STATUS_UNSUPPORTED;
                else if ((request->size != 4 && request->size != 8 && request->size != 12) ||
                    (request->size == 8 && (probe_get32(request->payload + 4) < 1 || probe_get32(request->payload + 4) > 50)) ||
                    (request->size == 12 && (probe_get32(request->payload + 4) != 0 ||
                     probe_get32(request->payload + 8) < 1000 || probe_get32(request->payload + 8) > 5000000))) {
                    status = STATUS_INVALID;
                } else if ((!arm_master_enabled(state) && !(request->command == CMD_JTAG_BEGIN &&
                            state->debug_protocol == PROBE_DEBUG_JTAG_ONLY)) || !state->swd_command) {
                    status = STATUS_UNSUPPORTED;
                } else if (!probe_authorize_swd(session, probe_get32(request->payload), now)) {
                    status = STATUS_DENIED;
                } else {
                    status = state->swd_command(session, request, reply->data, &reply->packet.size, now);
                    if (status) probe_release_state(state);
                }
                break;
            case CMD_JTAG_SEQUENCE:
                if (!request->size || request->size > 63) status = STATUS_INVALID;
                else if ((!arm_master_enabled(state) && !(state->debug_protocol == PROBE_DEBUG_JTAG_ONLY &&
                         (state->debug_interfaces & PROBE_DEBUG_MASTER))) ||
                         !state->swd_command) status = STATUS_UNSUPPORTED;
                else status = state->swd_command(session, request, reply->data, &reply->packet.size, now);
                break;
            case CMD_SWD_SELECT:
            case CMD_SWD_TRANSFER:
            case CMD_SWD_STATS:
            case CMD_SWD_BATCH:
            case CMD_SWD_CLOCK:
                if ((request->command == CMD_SWD_SELECT && request->size != 0 && request->size != 4) ||
                    (request->command == CMD_SWD_STATS && request->size != 0) ||
                    (request->command == CMD_SWD_TRANSFER &&
                     (request->size != 7 || request->payload[0] > 1 || request->payload[1] > 1 ||
                      (request->payload[2] & (uint8_t)~12u))) ||
                    (request->command == CMD_SWD_CLOCK && (request->size != 4 || probe_get32(request->payload) < 1000 || probe_get32(request->payload) > 5000000)) ||
                    (request->command == CMD_SWD_BATCH && (request->size < 8 || request->payload[0] < 1 || request->payload[0] > 16 ||
                     request->size != 1u + 7u * request->payload[0]))) {
                    status = STATUS_INVALID;
                } else if (request->command == CMD_SWD_BATCH) {
                    for (unsigned index = 0; index < request->payload[0]; ++index) {
                        const uint8_t *item = request->payload + 1 + 7 * index;
                        if (item[0] > 1 || item[1] > 1 || (item[2] & (uint8_t)~12u)) status = STATUS_INVALID;
                    }
                    if (status) break;
                    if (!arm_master_enabled(state) || !state->swd_command) status = STATUS_UNSUPPORTED;
                    else if (session->stopped || session->mode != PROBE_COOPERATIVE || probe_deadline_reached(session, now)) status = STATUS_DENIED;
                    else status = state->swd_command(session, request, reply->data, &reply->packet.size, now);
                } else if (!arm_master_enabled(state) || !state->swd_command) {
                    status = STATUS_UNSUPPORTED;
                } else if (session->stopped || session->mode != PROBE_COOPERATIVE || probe_deadline_reached(session, now)) {
                    status = STATUS_DENIED;
                } else {
                    status = state->swd_command(session, request, reply->data, &reply->packet.size, now);
                    if (!status && request->command == CMD_SWD_TRANSFER &&
                        request->payload[0] == 0 && request->payload[1] == 1 && request->payload[2] == 0 &&
                        state->auto_swap_pins && state->swd_swap_active &&
                        !swd_valid_dpidr(reply->data, reply->packet.size)) {
                        uint8_t retry_data[8];
                        uint32_t retry_size = 0;
                        if (state->swd_swap_active(session, now)) {
                            uint16_t retry_status = state->swd_command(session, request, retry_data, &retry_size, now);
                            if (!retry_status && swd_valid_dpidr(retry_data, retry_size)) {
                                uint8_t tmp = state->pinout_swdio;
                                state->pinout_swdio = state->pinout_swclk;
                                state->pinout_swclk = tmp;
                                state->auto_swap_active = !state->auto_swap_active;
                                ++state->pinout_revision;
                                memcpy(reply->data, retry_data, retry_size);
                                reply->packet.size = retry_size;
                            } else {
                                state->swd_swap_active(session, now);
                            }
                        }
                    }
                }
                break;
            case CMD_GPIO_INPUT:
            case CMD_LOOPBACK:
                if (request->size != 1 || request->payload[0] > (request->command == CMD_LOOPBACK ? 1 : PROBE_BOARD_DATA_GPIO_COUNT - 1)) {
                    status = STATUS_INVALID;
                } else if (request->command == CMD_GPIO_INPUT && state->runtime_pinout &&
                           !(state->pinout_mask & (1u << request->payload[0]))) {
                    status = STATUS_DENIED;
                } else if (session->mode != PROBE_OBSERVE) {
                    status = STATUS_DENIED;
                } else if (request->command == CMD_LOOPBACK) {
                    session->loopback = request->payload[0] != 0;
                } else {
                    const probe_claim claim = {RES_GPIO, request->payload[0], false};
                    if (!probe_claim_resources(&session->resources, 1, &claim, 1)) {
                        status = STATUS_CONFLICT;
                    }
                }
                break;
            case CMD_TIMING_START: {
                size_t count = request->size / 4;
                if (!count || count > PROBE_TIMING_LIMIT || request->size % 4) {
                    status = STATUS_INVALID;
                } else if (session->mode != PROBE_OBSERVE) {
                    status = STATUS_DENIED;
                } else if (state->timing.completed < state->timing.count) {
                    status = STATUS_CONFLICT;
                } else {
                    uint32_t offsets[PROBE_TIMING_LIMIT];
                    for (size_t index = 0; index < count; ++index) {
                        offsets[index] = probe_get32(request->payload + 4 * index);
                    }
                    if (!probe_timing_start(&state->timing, offsets, count, now)) {
                        status = STATUS_INVALID;
                    }
                }
                break;
            }
            case CMD_MOTION_LINK: case CMD_MOTION_ARM: case CMD_MOTION_READ: case CMD_MOTION_STOP: case CMD_MOTION_UNLINK:
            case CMD_MOTION_GRANT: case CMD_MOTION_PWM_LINK: case CMD_MOTION_PWM_UPDATE: case CMD_MOTION_PWM_READ:
            case CMD_MOTION_BRIDGE_LINK: case CMD_MOTION_BRIDGE_READ:
                if (!state->motion_command) status = STATUS_UNSUPPORTED;
                else if (state->gpio_lease.session) status = STATUS_CONFLICT;
                else status = state->motion_command(session, request, reply->data, &reply->packet.size, now);
                break;
            case CMD_MACRO_INFO: case CMD_MACRO_UPLOAD: case CMD_MACRO_COMMIT: case CMD_MACRO_START:
            case CMD_MACRO_POLL: case CMD_MACRO_SEND: case CMD_MACRO_STOP: case CMD_MACRO_UNLOAD:
            case CMD_MACRO_SAVE: case CMD_MACRO_LIST_SAVED: case CMD_MACRO_RESTORE_INACTIVE: case CMD_MACRO_REMOVE_SAVED:
            case CMD_MACRO_V3_CAPS: case CMD_MACRO_V3_DESCRIBE: case CMD_MACRO_V3_START: case CMD_MACRO_V3_RESULTS: case CMD_MACRO_V3_EDGE_INFO:
            case CMD_MODULE_PATCH: case CMD_MODULE_EVENTS: case CMD_MODULE_METRICS: case CMD_MODULE_CAPS:
            case CMD_MODULE_REBIND: case CMD_MODULE_ROUTE_CAPS: case CMD_MODULE_ROUTE_STATUS:
            case CMD_MODULE_ROUTE_PREPARE: case CMD_MODULE_ROUTE_CONTROL:
            case CMD_BENCH_CAPS: case CMD_BENCH_LIST: case CMD_BENCH_UPLOAD: case CMD_BENCH_COMMIT:
            case CMD_BENCH_READ: case CMD_BENCH_RESTORE: case CMD_BENCH_REMOVE: case CMD_BENCH_SAVE: case CMD_BENCH_PROVISION:
                if (!state->macro_command) status = STATUS_UNSUPPORTED;
                else if ((session->mode != PROBE_OBSERVE && session->mode != PROBE_COOPERATIVE) || session->stopped || session->dap_owned) status = STATUS_DENIED;
                else if (state->runtime_pinout && request->command == CMD_MACRO_START && request->size == 27 &&
                         request->payload[10] < PINOUT_CHANNELS && !(state->pinout_mask & (1u << request->payload[10]))) status = STATUS_DENIED;
                else if (state->runtime_pinout && request->command == CMD_MACRO_START && request->size == 42) status = STATUS_DENIED;
                else if (state->runtime_pinout && request->command == CMD_MACRO_V3_START && request->size >= 12 &&
                         request->payload[6] <= MACRO_V3_ENDPOINT_LIMIT && request->size >= 12u + request->payload[6]) {
                    for (uint32_t index = 0; index < request->payload[6]; ++index) {
                        uint8_t pin = request->payload[12 + index];
                        if (pin >= PINOUT_CHANNELS || !(state->pinout_mask & (1u << pin))) status = STATUS_DENIED;
                    }
                    if (!status) status = state->macro_command(session, state->gpio_io, request, reply->data, &reply->packet.size, now);
                }
                else if (state->runtime_pinout && (request->command == CMD_MODULE_REBIND ||
                         request->command == CMD_MODULE_ROUTE_PREPARE) && request->size >= 9 &&
                         request->payload[8] <= MACRO_V3_ENDPOINT_LIMIT && request->size >= 9u + request->payload[8]) {
                    for (uint32_t index = 0; index < request->payload[8]; ++index) {
                        uint8_t pin = request->payload[9 + index];
                        if (pin >= PINOUT_CHANNELS || !(state->pinout_mask & (1u << pin))) status = STATUS_DENIED;
                    }
                    if (!status) status = state->macro_command(session, state->gpio_io, request, reply->data, &reply->packet.size, now);
                }
                else status = state->macro_command(session, state->gpio_io, request, reply->data, &reply->packet.size, now);
                break;
            case CMD_CAPTURE_START:
            case CMD_CAPTURE_STATUS:
            case CMD_CAPTURE_READ:
            case CMD_CAPTURE_CANCEL:
            case CMD_CAPTURE_PACKED_READ:
            case CMD_CAPTURE_LIMITS:
            case CMD_CAPTURE_RLE_READ:
            case CMD_STREAM_START:
            case CMD_STREAM_STATUS:
            case CMD_STREAM_READ:
            case CMD_STREAM_CANCEL:
            {
                uint32_t capture_mask = state->pinout_mask;
                if (session->mode == PROBE_OBSERVE && state->debug_protocol == PROBE_DEBUG_NUVOTON_ICP)
                    capture_mask |= fixture_debug_pins(state);
                if (!state->capture_command) {
                    status = STATUS_UNSUPPORTED;
                } else if (session->mode != PROBE_OBSERVE && !probe_gpio_service(&state->gpio_lease, now)) {
                    status = STATUS_DENIED;
                } else if (state->runtime_pinout && capture_outside_pinout(request, capture_mask)) {
                    status = STATUS_DENIED;
                } else {
                    status = state->capture_command(&session->resources, request, reply->data,
                                                    sizeof reply->data, &reply->packet.size);
                }
                break;
            }
            case CMD_TIMING_READ:
            case CMD_TIMING_CANCEL:
                if (request->size) {
                    status = STATUS_INVALID;
                } else if (session->mode != PROBE_OBSERVE) {
                    status = STATUS_DENIED;
                } else if (request->command == CMD_TIMING_CANCEL) {
                    probe_timing_cancel(&state->timing);
                } else {
                    reply->data[0] = (uint8_t)state->timing.count;
                    reply->data[1] = (uint8_t)state->timing.completed;
                    for (size_t index = 0; index < state->timing.completed; ++index) {
                        put_time(reply->data + 2 + 16 * index, state->timing.samples[index].scheduled);
                        put_time(reply->data + 10 + 16 * index, state->timing.samples[index].serviced);
                    }
                    reply->packet.size = (uint32_t)(2 + 16 * state->timing.completed);
                }
                break;
            case CMD_KEEPALIVE:
            case CMD_RELEASE:
            case CMD_STOP:
            case CMD_RECOVER:
                if (request->size) {
                    status = STATUS_INVALID;
                } else if (request->command == CMD_STOP) {
                    probe_emergency(state);
                } else if (request->command == CMD_RELEASE) {
                    probe_release_state(state);
                } else if (request->command == CMD_RECOVER) {
                    probe_release_state(state);
                    session->stopped = false;
                } else if (session->tunnel_owned ||
                           (session->mode != PROBE_OBSERVE && session->mode != PROBE_COOPERATIVE)) {
                    status = STATUS_DENIED;
                } else {
                    probe_renew(session, now);
                }
                break;
            default:
                status = STATUS_UNSUPPORTED;
                break;
        }
    }
    if (!status && (reply->packet.size > PROBE_MAX_PAYLOAD ||
                    (!reply->packet.payload && reply->packet.size > sizeof(reply->data)))) {
        status = STATUS_INVALID;
    }
    if (status) {
        reply->packet.flags |= PROBE_ERROR;
        probe_put16(reply->data, status);
        reply->packet.size = 2;
        reply->packet.payload = reply->data;
    }
    if (!reply->packet.payload && reply->packet.size) {
        reply->packet.payload = reply->data;
    }
}
