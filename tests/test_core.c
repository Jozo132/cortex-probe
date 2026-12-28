#include "protocol/wire.h"
#include "protocol/dispatch.h"
#include "safety/session.h"
#include "usb/dap.h"
#include "swd/transfer.h"
#include "swd/controller.h"

#include <assert.h>
#include <string.h>

static probe_rx_result receive_frame(probe_rx *rx, const uint8_t *frame, size_t size,
                                     probe_packet *packet) {
    for (size_t index = 0; index + 1 < size; ++index) {
        assert(probe_receive(rx, frame[index], packet) == PROBE_RX_MORE);
    }
    return probe_receive(rx, frame[size - 1], packet);
}

typedef struct {
    bool input[108], output[512], directions[8];
    unsigned input_count, input_index, output_count, turn_count, releases;
    bool fail_read;
} swd_mock;

static bool swd_write(void *context, bool bit) {
    swd_mock *mock = context;
    assert(mock->output_count < sizeof(mock->output) / sizeof(mock->output[0]));
    mock->output[mock->output_count++] = bit;
    return true;
}

static bool swd_read(void *context, bool *bit) {
    swd_mock *mock = context;
    if (mock->fail_read) return false;
    assert(mock->input_index < mock->input_count);
    *bit = mock->input[mock->input_index++];
    return true;
}

static bool swd_turn(void *context, bool target_drives) {
    swd_mock *mock = context;
    assert(mock->turn_count < sizeof(mock->directions) / sizeof(mock->directions[0]));
    mock->directions[mock->turn_count++] = target_drives;
    return true;
}

static void swd_release(void *context) { ++((swd_mock *)context)->releases; }

static bool swd_write_bits(void *context, uint32_t bits, unsigned count) {
    assert(count > 0 && count <= 32);
    for (unsigned index = 0; index < count; ++index)
        if (!swd_write(context, ((bits >> index) & 1u) != 0)) return false;
    return true;
}

static bool swd_read_bits(void *context, uint32_t *bits, unsigned count) {
    assert(count > 0 && count <= 32);
    *bits = 0;
    for (unsigned index = 0; index < count; ++index) {
        bool bit;
        if (!swd_read(context, &bit)) return false;
        *bits |= (uint32_t)bit << index;
    }
    return true;
}

static void check_swd(bool bulk) {
    swd_mock mock = {0};
    const probe_swd_backend backend = {.context = &mock, .write_bit = swd_write, .read_bit = swd_read,
        .turnaround = swd_turn, .release = swd_release,
        .write_bits = bulk ? swd_write_bits : NULL, .read_bits = bulk ? swd_read_bits : NULL};
    const bool request[] = {true, false, true, false, false, true, false, true};
    uint32_t value = UINT32_C(0xa55ac33c), expected = value;
    mock.input[0] = true;
    mock.input_count = 36;
    bool parity = false;
    for (unsigned index = 0; index < 32; ++index) {
        mock.input[3 + index] = ((expected >> index) & 1u) != 0;
        parity ^= mock.input[3 + index];
    }
    mock.input[35] = parity;
    value = 0;
    assert(probe_swd_transfer(&backend, false, true, 0, &value) == PROBE_SWD_OK);
    assert(value == expected && mock.output_count == 16);
    for (unsigned index = 8; index < 16; ++index) assert(!mock.output[index]);
    assert(!memcmp(mock.output, request, sizeof(request)));
    assert(mock.turn_count == 2 && mock.directions[0] && !mock.directions[1] && mock.releases == 1);

    memset(&mock, 0, sizeof(mock));
    mock.input[0] = true; mock.input_count = 3;
    value = expected;
    assert(probe_swd_transfer(&backend, true, false, 12, &value) == PROBE_SWD_OK);
    assert(mock.output_count == 49 && mock.releases == 1);
    const bool write_request[] = {true, true, false, true, true, true, false, true};
    assert(!memcmp(mock.output, write_request, sizeof(write_request)));
    for (unsigned index = 0; index < 32; ++index) assert(mock.output[8 + index] == (((expected >> index) & 1u) != 0));
    assert(mock.output[40] == parity);
    for (unsigned index = 41; index < 49; ++index) assert(!mock.output[index]);

    for (uint8_t ack = 0; ack <= 7; ++ack) {
        if (ack == 1) continue;
        memset(&mock, 0, sizeof(mock));
        for (unsigned index = 0; index < 3; ++index) mock.input[index] = ((ack >> index) & 1u) != 0;
        mock.input_count = ack == 2 || ack == 4 ? 3 : 36;
        value = expected;
        probe_swd_result result = probe_swd_transfer(&backend, false, true, 0, &value);
        assert(result == (ack == 2 ? PROBE_SWD_WAIT : ack == 4 ? PROBE_SWD_FAULT :
                  ack == 0 || ack == 7 ? PROBE_SWD_NO_RESPONSE : PROBE_SWD_BAD_ACK));
        assert(value == expected && mock.output_count == 16 && mock.releases == 1);
        for (unsigned index = 8; index < 16; ++index) assert(!mock.output[index]);
    }
    memset(&mock, 0, sizeof(mock));
    mock.input[0] = true; mock.input_count = 36; mock.input[35] = true;
    value = expected;
    assert(probe_swd_transfer(&backend, false, true, 0, &value) == PROBE_SWD_PARITY && value == expected && mock.releases == 1);
    memset(&mock, 0, sizeof(mock));
    mock.fail_read = true;
    assert(probe_swd_transfer(&backend, false, true, 0, &value) == PROBE_SWD_IO && mock.releases == 1);
    assert(probe_swd_transfer(&backend, false, true, 2, &value) == PROBE_SWD_INVALID && mock.releases == 1);

    memset(&mock, 0, sizeof(mock));
    mock.input[0] = true; mock.input[36] = true; mock.input_count = 72;
    parity = false;
    for (unsigned index = 0; index < 32; ++index) {
        mock.input[39 + index] = ((expected >> index) & 1u) != 0;
        parity ^= mock.input[39 + index];
    }
    mock.input[71] = parity;
    value = 0;
    assert(probe_swd_read_ap(&backend, 4, &value) == PROBE_SWD_OK && value == expected);
    assert(mock.releases == 2 && mock.input_index == 72 && mock.turn_count == 4);
    assert(mock.output[1] && mock.output[2] && mock.output[3]);
    assert(!mock.output[17] && mock.output[18] && mock.output[19] && mock.output[20]);
    memset(&mock, 0, sizeof(mock));
    mock.input[1] = true; mock.input_count = 3;
    value = expected;
    assert(probe_swd_read_ap(&backend, 4, &value) == PROBE_SWD_WAIT && value == expected && mock.releases == 1);
    memset(&mock, 0, sizeof(mock));
    mock.input[0] = true; mock.input[38] = true; mock.input_count = 39;
    value = expected;
    assert(probe_swd_read_ap(&backend, 4, &value) == PROBE_SWD_FAULT && value == expected && mock.releases == 2);

    memset(&mock, 0, sizeof(mock));
    assert(probe_swd_select(&backend) == PROBE_SWD_OK && mock.output_count == 152 && mock.releases == 1);
    for (unsigned index = 0; index < 64; ++index) assert(mock.output[index] && mock.output[80 + index]);
    for (unsigned index = 0; index < 16; ++index) assert(mock.output[64 + index] == (((UINT16_C(0xe79e) >> index) & 1u) != 0));
    for (unsigned index = 144; index < 152; ++index) assert(!mock.output[index]);

    memset(&mock, 0, sizeof(mock));
    assert(probe_swd_select_v2(&backend, 0) == PROBE_SWD_OK && mock.output_count == 380 && mock.releases == 1);
    for (unsigned index = 0; index < 16; ++index) assert(mock.output[64 + index] == (((UINT16_C(0xe7bc) >> index) & 1u) != 0));
    for (unsigned index = 0; index < 16; ++index) assert(mock.output[144 + index] == (((UINT16_C(0xe3bc) >> index) & 1u) != 0));
    for (unsigned index = 372; index < 380; ++index) assert(!mock.output[index]);

    memset(&mock, 0, sizeof(mock));
    mock.input_count = 3;
    assert(probe_swd_select_v2(&backend, 0x00040927u) == PROBE_SWD_OK && mock.output_count == 429 && mock.turn_count == 2 && mock.releases == 1);

    memset(&mock, 0, sizeof(mock));
    mock.input[1] = true; mock.input[4] = true; mock.input[6] = true; mock.input_count = 42;
    value = expected;
    assert(probe_swd_transfer_retry(&backend, false, true, 0, &value, 3) == PROBE_SWD_OK);
    assert(value == 0 && mock.releases == 3 && mock.input_index == 42);
    memset(&mock, 0, sizeof(mock));
    mock.input[1] = true; mock.input[4] = true; mock.input_count = 6;
    value = expected;
    assert(probe_swd_transfer_retry(&backend, false, true, 0, &value, 2) == PROBE_SWD_WAIT);
    assert(value == expected && mock.releases == 2);
    assert(probe_swd_transfer_retry(&backend, false, true, 0, &value, 0) == PROBE_SWD_INVALID && mock.releases == 2);
    assert(probe_swd_transfer_retry(&backend, false, true, 0, &value, 33) == PROBE_SWD_INVALID && mock.releases == 2);

    memset(&mock, 0, sizeof(mock));
    mock.input[0] = true; mock.input[37] = true; mock.input[39] = true; mock.input_count = 75;
    parity = false;
    for (unsigned index = 0; index < 32; ++index) {
        mock.input[42 + index] = ((expected >> index) & 1u) != 0;
        parity ^= mock.input[42 + index];
    }
    mock.input[74] = parity;
    value = 0;
    assert(probe_swd_read_ap_retry(&backend, 4, &value, 2) == PROBE_SWD_OK && value == expected);
    assert(mock.releases == 3 && mock.input_index == 75 && mock.output_count == 48);
    assert(mock.output[1] && !mock.output[17] && !mock.output[33]);
}

static void check_swd_ownership(void) {
    swd_mock mock = {0};
    const probe_swd_backend backend = {.context = &mock, .write_bit = swd_write, .read_bit = swd_read, .turnaround = swd_turn, .release = swd_release};
    probe_swd_controller controller = {&backend, PROBE_SWD_OWNER_NONE};
    uint32_t value = 0;
    assert(!probe_swd_claim(&controller, PROBE_SWD_OWNER_NONE));
    assert(probe_swd_controller_select(&controller, PROBE_SWD_OWNER_MASTER) == PROBE_SWD_DENIED);
    assert(probe_swd_claim(&controller, PROBE_SWD_OWNER_MASTER));
    assert(!probe_swd_claim(&controller, PROBE_SWD_OWNER_DAP));
    assert(!probe_swd_release(&controller, PROBE_SWD_OWNER_DAP));
    assert(probe_swd_controller_transfer(&controller, PROBE_SWD_OWNER_DAP, false, true, 0, &value, 1) == PROBE_SWD_DENIED);
    assert(probe_swd_controller_read_ap(&controller, PROBE_SWD_OWNER_DAP, 0, &value, 1) == PROBE_SWD_DENIED);
    assert(mock.output_count == 0 && mock.releases == 0);
    mock.input[0] = true; mock.input_count = 36;
    assert(probe_swd_controller_transfer(&controller, PROBE_SWD_OWNER_MASTER, false, true, 0, &value, 1) == PROBE_SWD_OK);
    assert(probe_swd_release(&controller, PROBE_SWD_OWNER_MASTER) && mock.releases == 2);
    assert(probe_swd_claim(&controller, PROBE_SWD_OWNER_DAP));
    probe_swd_reset(&controller);
    assert(mock.releases == 3 && controller.owner == PROBE_SWD_OWNER_NONE);
    assert(probe_swd_claim(&controller, PROBE_SWD_OWNER_MASTER));
    probe_swd_reset(&controller);
    probe_swd_reset(&controller);
    assert(mock.releases == 4);
}

static void check_swd_ap_register(void) {
    swd_mock mock = {0};
    const probe_swd_backend backend = {.context = &mock, .write_bit = swd_write, .read_bit = swd_read, .turnaround = swd_turn, .release = swd_release};
    probe_swd_controller controller = {&backend, PROBE_SWD_OWNER_NONE};
    uint32_t value = UINT32_C(0xa55ac33c), expected = value;
    assert(probe_swd_controller_read_ap_register(&controller, PROBE_SWD_OWNER_MASTER, 7, 0xfc, &value, 1) == PROBE_SWD_DENIED);
    assert(probe_swd_claim(&controller, PROBE_SWD_OWNER_MASTER));
    assert(probe_swd_controller_read_ap_register(&controller, PROBE_SWD_OWNER_MASTER, 7, 0xfd, &value, 1) == PROBE_SWD_INVALID);
    assert(probe_swd_controller_read_ap_register(&controller, PROBE_SWD_OWNER_MASTER, 7, 0xfc, &value, 0) == PROBE_SWD_INVALID);
    assert(probe_swd_controller_read_ap_register(&controller, PROBE_SWD_OWNER_MASTER, 7, 0xfc, NULL, 1) == PROBE_SWD_INVALID);
    assert(mock.output_count == 0 && mock.releases == 0 && value == expected);

    mock.input[0] = true; mock.input[3] = true; mock.input[39] = true; mock.input_count = 75;
    bool parity = false;
    for (unsigned index = 0; index < 32; ++index) {
        mock.input[42 + index] = ((expected >> index) & 1u) != 0;
        parity ^= mock.input[42 + index];
    }
    mock.input[74] = parity;
    value = 0;
    assert(probe_swd_controller_read_ap_register(&controller, PROBE_SWD_OWNER_MASTER, 7, 0xfc, &value, 1) == PROBE_SWD_OK);
    assert(value == expected && mock.releases == 3 && mock.turn_count == 6);
    const bool select_request[] = {true, false, false, false, true, true, false, true};
    const bool ap_request[] = {true, true, true, true, true, false, false, true};
    const bool rdbuff_request[] = {true, false, true, true, true, true, false, true};
    assert(!memcmp(mock.output, select_request, sizeof(select_request)));
    const uint32_t select = UINT32_C(0x070000f0);
    for (unsigned index = 0; index < 32; ++index) assert(mock.output[8 + index] == (((select >> index) & 1u) != 0));
    assert(mock.output[40] && !mock.output[41]);
    assert(!memcmp(mock.output + 49, ap_request, sizeof(ap_request)));
    assert(!memcmp(mock.output + 65, rdbuff_request, sizeof(rdbuff_request)));

    memset(&mock, 0, sizeof(mock));
    mock.input[2] = true; mock.input_count = 3;
    value = expected;
    assert(probe_swd_controller_read_ap_register(&controller, PROBE_SWD_OWNER_MASTER, 0, 0xfc, &value, 1) == PROBE_SWD_FAULT);
    assert(value == expected && mock.releases == 1 && mock.output_count == 16);

    memset(&mock, 0, sizeof(mock));
    mock.input[0] = true; mock.input[5] = true; mock.input_count = 6;
    assert(probe_swd_controller_read_ap_register(&controller, PROBE_SWD_OWNER_MASTER, 0, 0xfc, &value, 1) == PROBE_SWD_FAULT);
    assert(value == expected && mock.releases == 2 && mock.output_count == 65);

    memset(&mock, 0, sizeof(mock));
    mock.input[0] = true; mock.input[3] = true; mock.input[41] = true; mock.input_count = 42;
    assert(probe_swd_controller_read_ap_register(&controller, PROBE_SWD_OWNER_MASTER, 0, 0xfc, &value, 1) == PROBE_SWD_FAULT);
    assert(value == expected && mock.releases == 3 && mock.output_count == 81);

    memset(&mock, 0, sizeof(mock));
    mock.input[1] = true; mock.input[3] = true; mock.input[6] = true; mock.input[42] = true; mock.input_count = 78;
    value = expected;
    assert(probe_swd_controller_read_ap_register(&controller, PROBE_SWD_OWNER_MASTER, 0, 0xfc, &value, 2) == PROBE_SWD_OK);
    assert(value == 0 && mock.releases == 4 && mock.input_index == 78);
}

static void check_swd_lease(void) {
    swd_mock mock = {0};
    const probe_swd_backend backend = {.context = &mock, .write_bit = swd_write, .read_bit = swd_read, .turnaround = swd_turn, .release = swd_release};
    probe_swd_controller controller = {&backend, PROBE_SWD_OWNER_NONE};
    probe_swd_lease lease = {0}, other = {0};
    probe_session session = {0};
    assert(!probe_swd_lease_acquire(&lease, &controller, &session, PROBE_SWD_OWNER_MASTER, 0));
    assert(probe_authorize(&session, PROBE_OBSERVE, 250, 0));
    assert(!probe_swd_lease_acquire(&lease, &controller, &session, PROBE_SWD_OWNER_MASTER, 0));
    session.mode = PROBE_COOPERATIVE;
    assert(!probe_swd_lease_acquire(&lease, &controller, &session, PROBE_SWD_OWNER_MASTER, 250000));
    session.stopped = true;
    assert(!probe_swd_lease_acquire(&lease, &controller, &session, PROBE_SWD_OWNER_MASTER, 0));
    session.stopped = false;
    const probe_claim conflict = {RES_GPIO, 16, true};
    assert(probe_claim_resources(&session.resources, 2, &conflict, 1));
    assert(!probe_swd_lease_acquire(&lease, &controller, &session, PROBE_SWD_OWNER_MASTER, 0));
    assert(controller.owner == PROBE_SWD_OWNER_NONE && mock.releases == 0);
    probe_release_resources(&session.resources, 2);
    assert(probe_swd_lease_acquire(&lease, &controller, &session, PROBE_SWD_OWNER_MASTER, 0));
    assert(session.resources.driver[16] == 4 && session.resources.driver[17] == 4);
    assert(!probe_swd_lease_acquire(&other, &controller, &session, PROBE_SWD_OWNER_DAP, 0));
    probe_swd_controller other_controller = {&backend, PROBE_SWD_OWNER_NONE};
    assert(!probe_swd_lease_acquire(&other, &other_controller, &session, PROBE_SWD_OWNER_DAP, 0));
    assert(!probe_swd_lease_release(&lease, PROBE_SWD_OWNER_DAP));
    assert(session.resources.driver[16] == 4 && mock.releases == 0);
    assert(probe_swd_lease_release(&lease, PROBE_SWD_OWNER_MASTER));
    assert(session.resources.driver[16] == 0 && session.resources.driver[17] == 0 && mock.releases == 1);
    assert(probe_swd_lease_acquire(&lease, &controller, &session, PROBE_SWD_OWNER_DAP, 0));
    session.stopped = true;
    probe_swd_lease_reset(&lease);
    probe_swd_lease_reset(&lease);
    assert(controller.owner == PROBE_SWD_OWNER_NONE && session.resources.driver[16] == 0 && mock.releases == 2);
}

static void check_resources(void) {
    probe_session session = {0};
    const probe_claim driver[] = {{RES_GPIO, 2, true}, {RES_DEBUG, 0, true}};
    const probe_claim observer[] = {{RES_GPIO, 2, false}};
    const probe_claim conflict[] = {{RES_GPIO, 3, true}, {RES_DEBUG, 0, true}};
    const probe_claim invalid[] = {{RES_DMA, 16, true}};
    assert(!probe_authorize(&session, PROBE_ISOLATED, 250, 0));
    assert(probe_authorize_swd(&session, 250, 0));
    assert(session.mode == PROBE_COOPERATIVE && session.deadline_us == 250000);
    assert(!probe_authorize(&session, PROBE_OBSERVE, 250, 0));
    probe_renew(&session, 10);
    assert(session.deadline_us == 250010);
    probe_release(&session);
    assert(probe_authorize(&session, PROBE_OBSERVE, 250, 100));
    assert(!probe_authorize_swd(&session, 250, 100));
    assert(probe_claim_resources(&session.resources, 1, driver, 2));
    assert(probe_claim_resources(&session.resources, 2, observer, 1));
    assert(!probe_claim_resources(&session.resources, 2, conflict, 2));
    assert(!probe_claim_resources(&session.resources, 2, invalid, 1));
    assert(session.resources.driver[3] == 0);
    assert(!probe_deadline_reached(&session, 250099));
    assert(probe_deadline_reached(&session, 250100));
    probe_release(&session);
    assert(probe_claim_resources(&session.resources, 2, conflict, 2));
    probe_release(&session);
    assert(session.resources.driver[3] == 0);
}

static uint16_t dispatch(probe_state *state, uint16_t command, const uint8_t *data, uint32_t size) {
    probe_packet request = {PROBE_VERSION, 0, command, UINT32_C(1234), size, data};
    probe_reply reply;
    probe_dispatch(state, &request, &reply, 1000);
    assert(reply.packet.id == request.id && reply.packet.command == command);
    return reply.packet.flags & PROBE_ERROR ? probe_get16(reply.packet.payload) : 0;
}

static bool policy_routes(uint8_t dio, uint8_t clock, uint32_t outputs, const uint8_t *pads) {
    (void)dio; (void)clock; (void)outputs; (void)pads;
    return true;
}

static bool policy_set(const uint8_t *data, size_t size, const uint8_t *pads) {
    (void)pads;
    return !size || (size == 1 && data[0] == 1);
}

static void check_receiver_policy_dispatch(void) {
    probe_state state = {.runtime_pinout = true, .pinout_routes = policy_routes,
        .set_receiver_policy = policy_set, .pinout_swdio = 16, .pinout_swclk = 17, .debug_interfaces = PROBE_DEBUG_MASTER};
    uint8_t pinout[PINOUT_BYTES] = {0};
    memcpy(pinout, "fixture", 7);
    probe_put16(pinout + PINOUT_NAME_BYTES, 1);
    const uint8_t valid[] = {1}, invalid[] = {2};
    assert(dispatch(&state, CMD_RECEIVER_POLICY_SET, valid, 1) == STATUS_INVALID);
    assert(!dispatch(&state, CMD_PINOUT_SET, pinout, sizeof pinout));
    assert(!dispatch(&state, CMD_RECEIVER_POLICY_SET, valid, 1));
    assert(state.receiver_policy_size == 1 && state.receiver_policy[0] == 1);
    assert(dispatch(&state, CMD_RECEIVER_POLICY_SET, invalid, 1) == STATUS_INVALID);
    assert(state.receiver_policy_size == 1 && state.receiver_policy[0] == 1);
    probe_packet request = {PROBE_VERSION, 0, CMD_RECEIVER_POLICY_GET, 1, 0, NULL};
    probe_reply reply;
    probe_dispatch(&state, &request, &reply, 0);
    assert(reply.packet.size == 1 && reply.packet.payload[0] == 1);
    state.pinout_outputs = 1;
    assert(dispatch(&state, CMD_RECEIVER_POLICY_SET, valid, 1) == STATUS_INVALID);
    state.pinout_outputs = 0;
    assert(!dispatch(&state, CMD_PINOUT_SET, pinout, sizeof pinout));
    assert(state.receiver_policy_size == 0);
}

static bool hil_active;
static unsigned hil_calls;
static bool mock_hil_active(void) { return hil_active; }
static uint16_t mock_hil_command(probe_session *session, const probe_gpio_io *io, const probe_packet *request,
                                 uint8_t *reply, uint32_t *size, uint64_t now) {
    (void)session; (void)io; (void)request; (void)reply; (void)size; (void)now;
    ++hil_calls;
    return 0;
}
static void check_hil_dispatch(void) {
    probe_state state = {.runtime_pinout = true, .pinout_mask = 3, .macro_active = mock_hil_active,
        .macro_command = mock_hil_command, .session = {.mode = PROBE_COOPERATIVE}};
    uint8_t settings[16] = {0};
    settings[6] = 2;
    settings[13] = 2;
    hil_active = false;
    hil_calls = 0;
    assert(dispatch(&state, CMD_MACRO_V3_START, settings, sizeof settings) == STATUS_DENIED && !hil_calls);
    settings[13] = 1;
    assert(!dispatch(&state, CMD_MACRO_V3_START, settings, sizeof settings) && hil_calls == 1);
    hil_active = true;
    assert(dispatch(&state, CMD_GPIO_INPUT, NULL, 0) == STATUS_CONFLICT);
    assert(!dispatch(&state, CMD_MACRO_POLL, NULL, 0) && hil_calls == 2);
    assert(!dispatch(&state, CMD_MACRO_STOP, NULL, 0) && hil_calls == 3);
    uint8_t rebind[] = {0,0,0,0, 0,0,0,0, 2, 0,2};
    assert(dispatch(&state, CMD_MODULE_REBIND, rebind, sizeof rebind) == STATUS_DENIED && hil_calls == 3);
    rebind[10] = 1;
    assert(!dispatch(&state, CMD_MODULE_REBIND, rebind, sizeof rebind) && hil_calls == 4);
    assert(!dispatch(&state, CMD_MODULE_ROUTE_CAPS, NULL, 0) && hil_calls == 5);
    const uint8_t route_id[] = {1,0,0,0};
    assert(!dispatch(&state, CMD_MODULE_ROUTE_STATUS, route_id, sizeof route_id) && hil_calls == 6);
    assert(!dispatch(&state, CMD_CAPABILITIES, NULL, 0));
    probe_packet env = {PROBE_VERSION,0,CMD_MODULE_ROUTE_ENV,23,0,NULL};
    probe_reply snapshot;
    probe_dispatch(&state,&env,&snapshot,1000);
    assert(snapshot.packet.size == 88);
    uint8_t guarded[2+88+sizeof rebind] = {0};
    probe_put16(guarded,CMD_MODULE_REBIND);
    memcpy(guarded+2,snapshot.data,88);
    memcpy(guarded+90,rebind,sizeof rebind);
    assert(!dispatch(&state,CMD_MODULE_ROUTE_BOUND,guarded,sizeof guarded));
    ++state.receiver_revision;
    assert(dispatch(&state,CMD_MODULE_ROUTE_BOUND,guarded,sizeof guarded)==STATUS_CONFLICT);
    probe_put16(guarded,CMD_BOOTSEL);
    assert(dispatch(&state,CMD_MODULE_ROUTE_BOUND,guarded,sizeof guarded)==STATUS_INVALID);
    const probe_claim claims[] = {{RES_GPIO, 0, true}, {RES_TIMER, 0, true}};
    assert(probe_claim_resources(&state.session.resources, 5, claims, 2));
    state.session.mode = PROBE_COOPERATIVE;
    probe_release_state(&state);
    assert(state.session.mode == PROBE_REPLAY && state.session.resources.driver[0] == 5);
    assert(!probe_claim_resources(&state.session.resources, 6, claims, 2));
    probe_release_resources(&state.session.resources, 5);
    assert(probe_claim_resources(&state.session.resources, 6, claims, 2));
    probe_release_resources(&state.session.resources, 6);
    hil_active = false;
}

static uint8_t mock_internal(probe_resources *resources, uint8_t test, uint32_t *detail) {
    (void)resources;
    *detail = UINT32_C(123) + test;
    return 0;
}

static unsigned swd_calls;
static uint16_t mock_swd(probe_session *session, const probe_packet *request, uint8_t *data, uint32_t *size, uint64_t now) {
    (void)data; (void)size; (void)now;
    assert(session->mode == PROBE_COOPERATIVE);
    assert(request->command >= CMD_SWD_BEGIN && request->command <= CMD_SWD_CLOCK);
    ++swd_calls;
    return 0;
}

static void check_swd_dispatch(void) {
    probe_state state = {.swd_command = mock_swd};
    const uint8_t timeout[] = {250, 0, 0, 0};
    const uint8_t too_fast[] = {250, 0, 0, 0, 0, 0, 0, 0};
    const uint8_t too_slow[] = {250, 0, 0, 0, 51, 0, 0, 0};
    uint8_t pio_clock[] = {250, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0};
    const uint8_t transfer[] = {0, 1, 0, 0, 0, 0, 0};
    swd_calls = 0;
    assert(dispatch(&state, CMD_SWD_BEGIN, too_fast, sizeof(too_fast)) == STATUS_INVALID);
    assert(dispatch(&state, CMD_SWD_BEGIN, too_slow, sizeof(too_slow)) == STATUS_INVALID);
    assert(dispatch(&state, CMD_SWD_BEGIN, pio_clock, sizeof(pio_clock)) == STATUS_INVALID);
    probe_put32(pio_clock + 8, 999);
    assert(dispatch(&state, CMD_SWD_BEGIN, pio_clock, sizeof(pio_clock)) == STATUS_INVALID);
    probe_put32(pio_clock + 8, 5000001);
    assert(dispatch(&state, CMD_SWD_BEGIN, pio_clock, sizeof(pio_clock)) == STATUS_INVALID);
    probe_put32(pio_clock + 8, 1000);
    pio_clock[4] = 1;
    assert(dispatch(&state, CMD_SWD_BEGIN, pio_clock, sizeof(pio_clock)) == STATUS_INVALID);
    pio_clock[4] = 0;
#if PROBE_PROFILE_CONNECTED
    assert(!dispatch(&state, CMD_SWD_BEGIN, pio_clock, sizeof(pio_clock)) && swd_calls == 1);
    probe_release(&state.session);
    swd_calls = 0;
    assert(dispatch(&state, CMD_SWD_TRANSFER, transfer, sizeof(transfer)) == STATUS_DENIED);
    assert(!dispatch(&state, CMD_SWD_BEGIN, timeout, sizeof(timeout)) && swd_calls == 1);
    assert(!dispatch(&state, CMD_SWD_SELECT, NULL, 0) && swd_calls == 2);
    assert(!dispatch(&state, CMD_SWD_TRANSFER, transfer, sizeof(transfer)) && swd_calls == 3);
    assert(dispatch(&state, CMD_SWD_TRANSFER, transfer, sizeof(transfer) - 1) == STATUS_INVALID && swd_calls == 3);
    const uint8_t bad_batch[] = {2, 0, 1, 0, 0, 0, 0, 0, 3, 1, 0, 0, 0, 0, 0};
    assert(dispatch(&state, CMD_SWD_BATCH, bad_batch, sizeof(bad_batch)) == STATUS_INVALID && swd_calls == 3);
    assert(!dispatch(&state, CMD_KEEPALIVE, NULL, 0));
    probe_packet expired = {PROBE_VERSION, 0, CMD_SWD_SELECT, 3, 0, NULL};
    probe_reply expired_reply;
    probe_dispatch(&state, &expired, &expired_reply, state.session.deadline_us);
    assert(probe_get16(expired_reply.packet.payload) == STATUS_DENIED && swd_calls == 3);
    assert(!dispatch(&state, CMD_STOP, NULL, 0));
    assert(dispatch(&state, CMD_SWD_SELECT, NULL, 0) == STATUS_DENIED);
#else
    assert(dispatch(&state, CMD_SWD_BEGIN, timeout, sizeof(timeout)) == STATUS_UNSUPPORTED);
    assert(dispatch(&state, CMD_SWD_TRANSFER, transfer, sizeof(transfer)) == STATUS_UNSUPPORTED);
#endif
}

static unsigned quiesce_calls;

static uint16_t mock_swio_failure;

static uint16_t mock_swio(probe_session *session, uint8_t pin_number, const probe_packet *request, uint8_t *data,
                          uint32_t *size) {
    (void)data;
    (void)size;
    assert(session->mode == PROBE_COOPERATIVE);
    if (request->command == CMD_SWIO_BEGIN) {
        const probe_claim pin = {RES_GPIO, pin_number, true};
        assert(probe_claim_resources(&session->resources, 23, &pin, 1));
    }
    return mock_swio_failure;
}

static unsigned fixture_writes;
static bool fixture_save_ok;
static uint8_t saved_fixture[PROBE_FIXTURE_MAX_BYTES];
static size_t saved_fixture_size;

static bool save_fixture(const uint8_t *data, size_t size) {
    ++fixture_writes;
    if (!fixture_save_ok) return false;
    memcpy(saved_fixture, data, size);
    saved_fixture_size = size;
    return true;
}

static uint16_t mock_icp(probe_session *session, uint8_t data, uint8_t clock, uint8_t reset, const probe_packet *request, uint8_t *reply,
                         uint32_t *size) {
    (void)reply;
    (void)size;
    assert(session->mode == PROBE_COOPERATIVE);
    assert(data == 16 && clock == 17 && reset == 15);
    assert(request->command == CMD_ICP_BEGIN);
    return STATUS_ICP_NO_RESPONSE;
}

static bool mock_fixture_reset(uint8_t pin, bool loader) {
    assert(pin == 15 && !loader);
    return true;
}

static bool mock_uart_reset(uint8_t pin, const uint8_t *bytes, size_t count, uint16_t settle_us) {
    assert(pin == 7 && settle_us == 1000 && count == 2 && bytes[0] == 0x55 && bytes[1] == 0xaa);
    return true;
}

static bool mock_sample_inputs(uint32_t mask, uint32_t *levels) {
    assert(mask == 3);
    *levels = 1;
    return true;
}

static void check_uart_reset(void) {
    probe_state state = {.uart_enabled = true, .uart_reset = mock_uart_reset, .debug_protocol = PROBE_DEBUG_NONE,
                         .pinout_outputs = 1u << 7};
    const uint8_t request[] = {7, 0xe8, 3, 0x55, 0xaa};
    assert(dispatch(&state, CMD_UART_RESET, request, sizeof request) == STATUS_DENIED);
    assert(probe_authorize(&state.session, PROBE_OBSERVE, 1000, 0));
    state.session.tunnel_owned = true;
    state.pinout_outputs = 0;
    assert(dispatch(&state, CMD_UART_RESET, request, sizeof request) == STATUS_DENIED);
    state.pinout_outputs = 1u << 7;
    assert(!dispatch(&state, CMD_UART_RESET, request, sizeof request));
    assert(!state.session.resources.driver[7]);
    const uint8_t too_long[12] = {7};
    assert(dispatch(&state, CMD_UART_RESET, too_long, sizeof too_long) == STATUS_INVALID);
    state.runtime_pinout = true;
    state.sample_inputs = mock_sample_inputs;
    state.pinout_mask = 0x83;
    state.pinout_swdio = state.pinout_swclk = PROBE_NO_PIN;
    const uint8_t inputs[] = {3, 0, 0, 0};
    const uint8_t output[] = {0x80, 0, 0, 0};
    assert(dispatch(&state, CMD_SAMPLE_INPUTS, output, sizeof output) == STATUS_DENIED);
    assert(!dispatch(&state, CMD_SAMPLE_INPUTS, inputs, sizeof inputs));
    assert(!state.session.resources.driver[0] && !state.session.resources.driver[1]);
}

static void mock_jtag_routes(const uint8_t *pins) {
    if (pins) assert(pins[0] == 8 && pins[1] == 3 && pins[2] == 0 && pins[3] == 6);
}

static void check_fixture_dispatch(void) {
    probe_state state = {.runtime_pinout = true,
                         .jtag_routes = mock_jtag_routes,
                         .pinout_routes = policy_routes,
                         .set_receiver_policy = policy_set,
                         .save_fixture = save_fixture,
                         .swio_command = mock_swio,
                         .icp_command = mock_icp,
                         .pinout_swdio = 16,
                         .pinout_swclk = 17,
                         .debug_interfaces = PROBE_DEBUG_MASTER};
    uint8_t wch[PROBE_FIXTURE_V1_HEADER_BYTES] = {1, PROBE_DEBUG_WCH, PROBE_DEBUG_MASTER, 15, PROBE_NO_PIN};
    memcpy(wch + 8, "wch", 3);
    probe_put16(wch + 8 + PINOUT_NAME_BYTES, 3);
    const uint8_t watchdog[] = {250, 0, 0, 0};
    fixture_writes = 0;
    fixture_save_ok = true;
    mock_swio_failure = 0;
    assert(!dispatch(&state, CMD_FIXTURE_SET, wch, sizeof wch));
    assert(!dispatch(&state, CMD_FIXTURE_SET, wch, sizeof wch) && fixture_writes == 1);
    assert(!dispatch(&state, CMD_SWIO_BEGIN, watchdog, sizeof watchdog));
    assert(state.session.resources.driver[15] && !state.session.resources.driver[16]);
    assert(dispatch(&state, CMD_FIXTURE_SET, wch, sizeof wch) == STATUS_CONFLICT);
    assert(!dispatch(&state, CMD_RELEASE, NULL, 0));
    wch[3] = 0;
    assert(dispatch(&state, CMD_FIXTURE_SET, wch, sizeof wch) == STATUS_INVALID && fixture_writes == 1);
    wch[3] = 17;
    fixture_save_ok = false;
    assert(dispatch(&state, CMD_FIXTURE_SET, wch, sizeof wch) == STATUS_FIXTURE_STORAGE);
    assert(state.pinout_swdio == 15 && fixture_writes == 2);
    assert(probe_fixture_restore(&state, saved_fixture, saved_fixture_size));
    assert(state.pinout_swdio == 15 && state.debug_protocol == PROBE_DEBUG_WCH && fixture_writes == 2);
    uint8_t wide[PROBE_FIXTURE_HEADER_BYTES] = {2, PROBE_DEBUG_NONE, 0, PROBE_NO_PIN, PROBE_NO_PIN,
                                              PROBE_NO_PIN, PROBE_NO_PIN};
    memcpy(wide + 12, "wide", 4);
    probe_put16(wide + 12 + PINOUT_NAME_BYTES + 2 * 16, 11);
    probe_put16(wide + 12 + PINOUT_NAME_BYTES + 2 * 17, 12);
    fixture_save_ok = true;
    assert(!dispatch(&state, CMD_FIXTURE_SET, wide, sizeof wide));
    assert(state.pinout_mask == 0x30000 && !state.uart_enabled);
    wide[5] = 16;
    wide[6] = 17;
    assert(dispatch(&state, CMD_FIXTURE_SET, wide, sizeof wide) == STATUS_INVALID);
    memset(wide + 12, 0, PINOUT_BYTES);
    assert(!dispatch(&state, CMD_FIXTURE_SET, wide, sizeof wide));
    assert(state.uart_enabled && state.uart_tx == 16 && state.uart_rx == 17);
    const uint8_t swap[] = {0, 1};
    assert(probe_authorize(&state.session, PROBE_OBSERVE, 1000, 0));
    assert(dispatch(&state, CMD_AUTO_SWAP, swap, sizeof swap) == STATUS_CONFLICT);
    assert(state.uart_tx == 16 && state.uart_rx == 17);
    assert(!dispatch(&state, CMD_RELEASE, NULL, 0));
    assert(!dispatch(&state, CMD_AUTO_SWAP, swap, sizeof swap));
    assert(state.uart_tx == 17 && state.uart_rx == 16);
    assert(!dispatch(&state, CMD_AUTO_SWAP, swap, sizeof swap));
    assert(state.uart_tx == 16 && state.uart_rx == 17);
    wide[5] = 9;
    wide[6] = 10;
    assert(!dispatch(&state, CMD_FIXTURE_SET, wide, sizeof wide));
    assert(probe_fixture_restore(&state, saved_fixture, saved_fixture_size));
    assert(state.uart_tx == 9 && state.uart_rx == 10);
    uint8_t tap[PROBE_FIXTURE_HEADER_BYTES] = {2, PROBE_DEBUG_JTAG_ONLY, PROBE_DEBUG_MASTER | PROBE_DEBUG_JTAG, 8, 3, 0, 6};
    assert(!dispatch(&state, CMD_FIXTURE_SET, tap, sizeof tap));
    assert(!state.uart_enabled && state.debug_protocol == PROBE_DEBUG_JTAG_ONLY);
    assert(!memcmp(state.jtag_pins, tap + 3, 4));
    assert(probe_fixture_restore(&state, saved_fixture, saved_fixture_size));
    tap[6] = 3;
    assert(dispatch(&state, CMD_FIXTURE_SET, tap, sizeof tap) == STATUS_INVALID);
    tap[6] = 6;
    memcpy(tap + 12, "tap", 3);
    probe_put16(tap + 12 + PINOUT_NAME_BYTES, 1);
    assert(dispatch(&state, CMD_FIXTURE_SET, tap, sizeof tap) == STATUS_INVALID);
    wide[6] = 14;
    assert(dispatch(&state, CMD_FIXTURE_SET, wide, sizeof wide) == STATUS_INVALID);
    wide[5] = 16;
    wide[6] = 17;
    wide[1] = PROBE_DEBUG_WCH;
    wide[2] = PROBE_DEBUG_MASTER;
    wide[3] = 16;
    assert(dispatch(&state, CMD_FIXTURE_SET, wide, sizeof wide) == STATUS_INVALID);

    uint8_t icp[PROBE_FIXTURE_HEADER_BYTES] = {2, PROBE_DEBUG_NUVOTON_ICP, PROBE_DEBUG_MASTER, 16, 17, PROBE_NO_PIN, PROBE_NO_PIN, 15};
    const uint8_t icp_watchdog[] = {0xf4, 1, 0, 0};
    assert(dispatch(&state, CMD_ICP_BEGIN, icp_watchdog, sizeof icp_watchdog) == STATUS_UNSUPPORTED);
    icp[7] = 16;
    assert(dispatch(&state, CMD_FIXTURE_SET, icp, sizeof icp) == STATUS_INVALID);
    icp[7] = 15;
    memcpy(icp + 12, "overlap", 7);
    probe_put16(icp + 12 + PINOUT_NAME_BYTES + 2 * 15, 4);
    assert(dispatch(&state, CMD_FIXTURE_SET, icp, sizeof icp) == STATUS_INVALID);
    memset(icp + 12, 0, PINOUT_BYTES);
    assert(!dispatch(&state, CMD_FIXTURE_SET, icp, sizeof icp));
    assert(probe_fixture_restore(&state, saved_fixture, saved_fixture_size) && state.pinout_reset == 15);
    assert(!dispatch(&state, CMD_CAPABILITIES, NULL, 0));
    assert(dispatch(&state, CMD_ICP_BEGIN, watchdog, sizeof watchdog) == STATUS_INVALID);
    assert(dispatch(&state, CMD_ICP_READ, NULL, 0) == STATUS_DENIED);
    assert(dispatch(&state, CMD_ICP_BEGIN, icp_watchdog, sizeof icp_watchdog) == STATUS_ICP_NO_RESPONSE);
    assert(state.session.mode == PROBE_REPLAY);

    state.open_drain_reset = mock_fixture_reset;
    const uint8_t reset_pin[] = {15}, clock_pin[] = {17}, loader[] = {15, 1};
    assert(dispatch(&state, CMD_OPEN_DRAIN_RESET, reset_pin, sizeof reset_pin) == STATUS_DENIED);
    assert(probe_authorize(&state.session, PROBE_OBSERVE, 1000, 0));
    assert(dispatch(&state, CMD_OPEN_DRAIN_RESET, clock_pin, sizeof clock_pin) == STATUS_DENIED);
    assert(dispatch(&state, CMD_OPEN_DRAIN_RESET, loader, sizeof loader) == STATUS_INVALID);
    assert(!dispatch(&state, CMD_OPEN_DRAIN_RESET, reset_pin, sizeof reset_pin));
    assert(!state.session.resources.driver[15]);
}

static void check_swio_dispatch(void) {
    probe_state state = {0};
    const uint8_t watchdog[] = {250, 0, 0, 0};
    const uint8_t read[] = {0x11};
    const uint8_t bad_address[] = {0x80};
    assert(dispatch(&state, CMD_SWIO_BEGIN, watchdog, sizeof(watchdog)) == STATUS_UNSUPPORTED);
    state.swio_command = mock_swio;
    state.debug_protocol = PROBE_DEBUG_WCH;
    state.debug_interfaces = PROBE_DEBUG_MASTER;
    state.pinout_swdio = 16;
    assert(dispatch(&state, CMD_SWIO_TRANSFER, read, sizeof(read)) == STATUS_DENIED);
    assert(dispatch(&state, CMD_SWIO_BEGIN, watchdog, sizeof(watchdog) - 1) == STATUS_INVALID);
    mock_swio_failure = STATUS_SWIO_NO_RESPONSE;
    assert(dispatch(&state, CMD_SWIO_BEGIN, watchdog, sizeof(watchdog)) == STATUS_SWIO_NO_RESPONSE);
    assert(state.session.mode == PROBE_REPLAY && !state.session.resources.driver[16]);
    mock_swio_failure = 0;
    assert(!dispatch(&state, CMD_SWIO_BEGIN, watchdog, sizeof(watchdog)));
    assert(state.session.resources.driver[16] == 23);
    assert(dispatch(&state, CMD_SWIO_BEGIN, watchdog, sizeof(watchdog)) == STATUS_DENIED);
    state.session.tunnel_owned = true;
    assert(dispatch(&state, CMD_SWIO_TRANSFER, read, sizeof(read)) == STATUS_DENIED);
    assert(dispatch(&state, CMD_KEEPALIVE, NULL, 0) == STATUS_DENIED);
    assert(!dispatch(&state, CMD_RELEASE, NULL, 0));
    assert(!state.session.tunnel_owned && !state.session.resources.driver[16]);
    assert(!dispatch(&state, CMD_SWIO_BEGIN, watchdog, sizeof(watchdog)));
    assert(dispatch(&state, CMD_SWIO_TRANSFER, bad_address, sizeof(bad_address)) == STATUS_INVALID);
    assert(!dispatch(&state, CMD_SWIO_TRANSFER, read, sizeof(read)));
    mock_swio_failure = STATUS_SWIO_TIMEOUT;
    assert(dispatch(&state, CMD_SWIO_TRANSFER, read, sizeof(read)) == STATUS_SWIO_TIMEOUT);
    assert(state.session.mode == PROBE_REPLAY && !state.session.resources.driver[16]);
}

static void mock_quiesce(probe_resources *resources) {
    assert(resources->observers[15] == 1);
    ++quiesce_calls;
}

static void check_teardown(void) {
    const uint16_t commands[] = {CMD_RELEASE, CMD_STOP, CMD_BOOTSEL, CMD_RECOVER};
    const uint8_t pin = 15;
    for (size_t index = 0; index < 6; ++index) {
        probe_state state = {.quiesce = mock_quiesce};
        quiesce_calls = 0;
        assert(probe_authorize(&state.session, PROBE_OBSERVE, 250, 0));
        assert(!dispatch(&state, CMD_GPIO_INPUT, &pin, 1));
        assert(!probe_expire_state(&state, 249999) && !quiesce_calls);
        if (index == 4) {
            assert(probe_expire_state(&state, 250000));
            assert(!probe_expire_state(&state, 250001) && state.expiries == 1);
        } else if (index == 5) {
            probe_release_state(&state);
        } else if (commands[index] == CMD_BOOTSEL) {
            assert(!dispatch(&state, CMD_BOOTSEL, (const uint8_t *)"BOOTSEL", 7));
        } else {
            assert(!dispatch(&state, commands[index], NULL, 0));
        }
        assert(quiesce_calls == 1 && !state.session.resources.observers[pin]);
        assert(state.session.mode == PROBE_REPLAY && state.session.stopped == (index == 1));
    }
}

static bool stimulus_running;

static bool mock_stimulus_active(void) { return stimulus_running; }
static void mock_stimulus_cancel(void) { stimulus_running = false; }

static uint16_t mock_stimulus_command(probe_gpio_lease *lease, const probe_packet *request,
                                      uint8_t *data, uint32_t *size) {
    (void)data; (void)size;
    assert(lease->session && stimulus_running);
    if (request->command == CMD_STIMULUS_CANCEL) mock_stimulus_cancel();
    else assert(request->command == CMD_STIMULUS_STATUS);
    return 0;
}

static bool mock_stimulus_prepare(void *context, uint32_t mask) {
    (void)context;
    return mask == 1;
}

static bool mock_stimulus_release(void *context, uint32_t mask) {
    assert(!stimulus_running);
    ++*(unsigned *)context;
    return mask == 1;
}

static uint32_t mock_stimulus_read(void *context) { (void)context; return 0; }

static void check_stimulus_dispatch(void) {
    const uint16_t fenced[] = {CMD_SWD_BEGIN, CMD_SWD_TRANSFER, CMD_SWD_BATCH, CMD_GPIO_RECEIVE,
        CMD_GPIO_RELEASE, CMD_GPIO_DRIVE_BATCH, CMD_STIMULUS_START, CMD_BOOTSEL};
    const uint8_t job_id[] = {1, 0, 0, 0};
    for (unsigned exit_path = 0; exit_path < 4; ++exit_path) {
        unsigned releases = 0;
        const probe_gpio_io io = {.context = &releases, .prepare = mock_stimulus_prepare,
            .release = mock_stimulus_release, .read = mock_stimulus_read};
        probe_state state = {.stimulus_active = mock_stimulus_active, .stimulus_cancel = mock_stimulus_cancel,
            .stimulus_command = mock_stimulus_command, .swd_command = mock_swd};
        assert(probe_authorize_swd(&state.session, 250, 0));
        assert(probe_gpio_acquire(&state.gpio_lease, &state.session, &io, 1, 0));
        stimulus_running = true;
        for (size_t index = 0; index < sizeof fenced / sizeof fenced[0]; ++index) {
            assert(dispatch(&state, fenced[index], NULL, 0) == STATUS_CONFLICT);
        }
        assert(!dispatch(&state, CMD_ECHO, NULL, 0));
    #if PROBE_PROFILE_CONNECTED
        assert(!dispatch(&state, CMD_SWD_STATS, NULL, 0));
    #endif
        assert(!dispatch(&state, CMD_STIMULUS_STATUS, job_id, sizeof job_id));
        assert(stimulus_running && !releases);
        if (exit_path == 0) {
            assert(!dispatch(&state, CMD_STIMULUS_CANCEL, job_id, sizeof job_id));
            assert(!stimulus_running && !releases && state.gpio_lease.session);
            assert(!dispatch(&state, CMD_RELEASE, NULL, 0));
        } else if (exit_path == 1) {
            assert(!dispatch(&state, CMD_RELEASE, NULL, 0));
        } else if (exit_path == 2) {
            assert(!dispatch(&state, CMD_STOP, NULL, 0));
        } else {
            assert(probe_expire_state(&state, state.session.deadline_us));
        }
        assert(!stimulus_running && releases == 1 && !state.gpio_lease.session);
        assert(!state.session.resources.driver[0]);
    }
}

static void check_dispatch(void) {
    probe_state state = {.internal_test = mock_internal};
    const uint8_t enable[] = {1}, protected_pin[] = {23}, good_pin[] = {15};
    const uint8_t lease[] = {PROBE_OBSERVE, 250, 0, 0, 0};
    const uint8_t offsets[] = {0, 0, 0, 0, 3, 0, 0, 0};
    assert(dispatch(&state, CMD_LOOPBACK, enable, 1) == STATUS_DENIED);
    probe_packet internal_request = {PROBE_VERSION, 0, CMD_INTERNAL_TEST, 15, 1, enable};
    probe_reply internal_reply;
    probe_dispatch(&state, &internal_request, &internal_reply, 1000);
#if PROBE_PROFILE_CONNECTED
    assert(internal_reply.packet.flags & PROBE_ERROR);
    assert(probe_get16(internal_reply.packet.payload) == STATUS_DENIED);
    for (uint8_t test = 1; test <= 68; ++test) {
        assert(dispatch(&state, CMD_INTERNAL_TEST, &test, 1) == STATUS_DENIED);
    }
    const uint8_t gpio_test[] = {0};
    internal_request.payload = gpio_test;
    probe_dispatch(&state, &internal_request, &internal_reply, 1000);
    assert(internal_reply.packet.size == 5 && probe_get32(internal_reply.packet.payload + 1) == 123);
#else
    assert(internal_reply.packet.size == 5 && probe_get32(internal_reply.packet.payload + 1) == 124);
#endif
    assert(dispatch(&state, CMD_TIMING_START, offsets, sizeof(offsets)) == STATUS_DENIED);
    assert(!dispatch(&state, CMD_AUTHORIZE, lease, sizeof(lease)));
    assert(!dispatch(&state, CMD_TIMING_START, offsets, sizeof(offsets)));
    assert(dispatch(&state, CMD_TIMING_START, offsets, sizeof(offsets)) == STATUS_CONFLICT);
    probe_timing_service(&state.timing, 1999);
    assert(state.timing.completed == 0);
    probe_timing_service(&state.timing, 2001);
    assert(state.timing.completed == 1 && state.timing.samples[0].serviced == 2001);
    probe_timing_service(&state.timing, 2006);
    assert(state.timing.completed == 2 && state.timing.samples[1].scheduled == 2003);
    assert(!dispatch(&state, CMD_LOOPBACK, enable, 1) && state.session.loopback);
    assert(dispatch(&state, CMD_GPIO_INPUT, protected_pin, 1) == STATUS_INVALID);
    assert(!dispatch(&state, CMD_GPIO_INPUT, good_pin, 1));
    assert(!dispatch(&state, CMD_STOP, NULL, 0));
    assert(!state.session.loopback && state.session.stopped && state.stops == 1 && !state.timing.count);
    assert(dispatch(&state, CMD_INTERNAL_TEST, enable, 1) == STATUS_DENIED);
    assert(dispatch(&state, CMD_AUTHORIZE, lease, sizeof(lease)) == STATUS_DENIED);
    assert(!dispatch(&state, CMD_RECOVER, NULL, 0));
    assert(state.session.mode == PROBE_REPLAY && !state.session.stopped);
    assert(dispatch(&state, 0x0300, NULL, 0) == STATUS_UNSUPPORTED);
}

static bool dap_connect(void *context) { return !(*(unsigned *)context)++; }
static void dap_disconnect(void *context) { *(unsigned *)context = 0; }
static probe_swd_result dap_transfer_mock(void *context, bool ap, bool read, uint8_t address,
                                         uint32_t *value, unsigned attempts) {
    unsigned *calls = context;
    ++*calls;
    assert(attempts == 3);
    if (ap) return PROBE_SWD_OK;
    if (!read) return *value == UINT32_C(0x12345678) ? PROBE_SWD_OK : PROBE_SWD_FAULT;
    *value = address == 12 ? UINT32_C(0xaabbccdd) : UINT32_C(0x1ba01477);
    return PROBE_SWD_OK;
}

static void check_dap(void) {
    uint8_t data[PROBE_DAP_SIZE] = {0, 0xf0};
    assert(probe_dap_reply(data, 2, "TEST", NULL) == 3 && data[1] == 1 && data[2] == 0);
    data[0] = 0;
    data[1] = 0xff;
    assert(probe_dap_reply(data, 2, "TEST", NULL) == 4 && probe_get16(data + 2) == PROBE_DAP_SIZE);
    data[0] = 0x02;
    data[1] = 1;
    assert(probe_dap_reply(data, 2, "TEST", NULL) == 2 && data[1] == 0);
    unsigned claims = 0;
    const probe_dap_io io = {.context = &claims, .connect = dap_connect, .disconnect = dap_disconnect};
    data[1] = 2;
    assert(probe_dap_reply(data, 2, "TEST", &io) == 2 && data[1] == 0 && claims == 0);
    data[1] = 1;
    assert(probe_dap_reply(data, 2, "TEST", &io) == 2 && data[1] == 1 && claims == 1);
    assert(probe_dap_reply(data, 2, "TEST", &io) == 2 && data[1] == 0 && claims == 2);
    data[0] = 3;
    assert(probe_dap_reply(data, 1, "TEST", &io) == 2 && data[1] == 0 && claims == 0);
    data[0] = 0x05;
    assert(probe_dap_reply(data, 7, "TEST", NULL) == 1 && data[0] == 0xff);
    probe_dap_config config = {.wait_retries = 2};
    const probe_dap_io transfers = {.context = &claims, .transfer = dap_transfer_mock, .config = &config};
    const uint8_t mixed[] = {5, 0, 3, 0, 0x78, 0x56, 0x34, 0x12, 2, 3};
    memcpy(data, mixed, sizeof(mixed));
    assert(probe_dap_reply(data, sizeof(mixed), "TEST", &transfers) == 11);
    assert(data[1] == 3 && data[2] == 1 && claims == 4);
    assert(probe_get32(data + 3) == UINT32_C(0x1ba01477) && probe_get32(data + 7) == UINT32_C(0xaabbccdd));
    const uint8_t block[] = {6, 0, 2, 0, 3};
    memcpy(data, block, sizeof(block));
    assert(probe_dap_reply(data, sizeof(block), "TEST", &transfers) == 12);
    assert(probe_get16(data + 1) == 2 && data[3] == 1 && claims == 8);
    assert(probe_get32(data + 4) == UINT32_C(0xaabbccdd) && probe_get32(data + 8) == UINT32_C(0xaabbccdd));
    memcpy(data, mixed, 5);
    assert(probe_dap_reply(data, 5, "TEST", &transfers) == 3 && !data[1] && data[2] == 8 && claims == 8);
    memcpy(data, mixed, sizeof(mixed) - 1);
    assert(probe_dap_reply(data, sizeof(mixed) - 1, "TEST", &transfers) == 3 && !data[1] && data[2] == 8 && claims == 8);
    memcpy(data, block, sizeof(block));
    data[2] = 16;
    assert(probe_dap_reply(data, sizeof(block), "TEST", &transfers) == 4 && !probe_get16(data + 1) && data[3] == 8 && claims == 8);
}

static void check_bootsel(void) {
    probe_state debugger = {0};
    debugger.session.dap_owned = true;
    assert(dispatch(&debugger, CMD_BOOTSEL, (const uint8_t *)"BOOTSEL", 7) == STATUS_CONFLICT);
    assert(dispatch(&debugger, CMD_RELEASE, NULL, 0) == STATUS_CONFLICT && debugger.session.dap_owned);
    assert(dispatch(&debugger, CMD_KEEPALIVE, NULL, 0) == STATUS_CONFLICT);
    assert(dispatch(&debugger, CMD_RECOVER, NULL, 0) == STATUS_CONFLICT);
    assert(!dispatch(&debugger, CMD_STOP, NULL, 0) && !debugger.session.dap_owned && debugger.session.stopped);
    probe_state state = {0};
    const uint8_t lease[] = {PROBE_OBSERVE, 250, 0, 0, 0};
    const uint8_t enable[] = {1}, pin[] = {0}, offsets[] = {0, 0, 0, 0};
    assert(!dispatch(&state, CMD_AUTHORIZE, lease, sizeof(lease)));
    assert(!dispatch(&state, CMD_GPIO_INPUT, pin, sizeof(pin)));
    assert(!dispatch(&state, CMD_LOOPBACK, enable, sizeof(enable)));
    assert(!dispatch(&state, CMD_TIMING_START, offsets, sizeof(offsets)));

    probe_packet request = {PROBE_VERSION, 0, CMD_BOOTSEL, 17, 7, (const uint8_t *)"BOOTSEl"};
    probe_reply reply;
    probe_dispatch(&state, &request, &reply, 1000);
    assert(!reply.enter_bootsel && probe_get16(reply.packet.payload) == STATUS_INVALID);
    assert(state.session.loopback && state.timing.count == 1 && state.session.resources.observers[0] == 1);

    request.payload = (const uint8_t *)"BOOTSEL";
    probe_dispatch(&state, &request, &reply, 1001);
    assert(reply.enter_bootsel && reply.packet.flags == PROBE_RESPONSE && !reply.packet.size);
    assert(reply.packet.id == request.id && reply.packet.command == CMD_BOOTSEL);
    assert(state.session.mode == PROBE_REPLAY && !state.session.loopback && !state.timing.count);
    assert(!state.session.resources.observers[0]);
}

static void check_cnc_dispatch(void) {
    unsigned releases = 0;
    const probe_gpio_io io = {.context = &releases, .prepare = mock_stimulus_prepare,
        .release = mock_stimulus_release, .read = mock_stimulus_read};
    probe_state state = {.cnc_active = mock_stimulus_active, .cnc_cancel = mock_stimulus_cancel,
        .swd_command = mock_swd};
    assert(probe_authorize_swd(&state.session, 250, 0));
    assert(probe_gpio_acquire(&state.gpio_lease, &state.session, &io, 1, 0));
    stimulus_running = true;
    assert(dispatch(&state, CMD_SWD_TRANSFER, NULL, 0) == STATUS_CONFLICT);
    assert(dispatch(&state, CMD_GPIO_RELEASE, NULL, 0) == STATUS_CONFLICT);
    assert(dispatch(&state, CMD_CAPTURE_START, NULL, 0) == STATUS_CONFLICT);
    assert(dispatch(&state, CMD_BOOTSEL, NULL, 0) == STATUS_CONFLICT);
    assert(!dispatch(&state, CMD_RELEASE, NULL, 0));
    assert(!stimulus_running && releases == 1 && !state.gpio_lease.session);
}

#if PROBE_PROFILE_CONNECTED
static bool mock_swd_swapped;
static unsigned mock_swd_swap_calls;
static bool mock_swd_respond_when_swapped;
static uint16_t mock_swd_swap_cmd(probe_session *session, const probe_packet *request,
                                  uint8_t *data, uint32_t *size, uint64_t now) {
    (void)session;
    (void)now;
    if (request->command == CMD_SWD_BEGIN || request->command == CMD_SWD_SELECT) {
        *size = 0;
        return 0;
    }
    if (request->command == CMD_SWD_TRANSFER) {
        *size = 5;
        if (mock_swd_respond_when_swapped && mock_swd_swapped) {
            data[0] = PROBE_SWD_OK;
            probe_put32(data + 1, UINT32_C(0x0bb11477));
        } else {
            data[0] = PROBE_SWD_BAD_ACK;
            probe_put32(data + 1, 0);
        }
        return 0;
    }
    return STATUS_UNSUPPORTED;
}

static bool mock_swd_swap_active(probe_session *session, uint64_t now) {
    (void)session;
    (void)now;
    mock_swd_swapped = !mock_swd_swapped;
    ++mock_swd_swap_calls;
    return true;
}
#endif

static bool mock_icp_respond_on_17_16;
static uint8_t mock_icp_last_dio, mock_icp_last_clk;
static uint16_t mock_icp_swap_cmd(probe_session *session, uint8_t data_pin, uint8_t clock_pin,
                                  uint8_t reset_pin, const probe_packet *request,
                                  uint8_t *data, uint32_t *size) {
    (void)session;
    (void)reset_pin;
    mock_icp_last_dio = data_pin;
    mock_icp_last_clk = clock_pin;
    if (request->command == CMD_ICP_BEGIN) {
        if (mock_icp_respond_on_17_16 && data_pin == 17 && clock_pin == 16) {
            data[0] = 0x50;
            data[1] = 0x36;
            data[2] = 0xda;
            *size = 3;
            return 0;
        }
        return STATUS_ICP_NO_RESPONSE;
    }
    *size = 0;
    return 0;
}

static uint16_t mock_passive_capture(probe_resources *resources, const probe_packet *request,
                                     uint8_t *reply, size_t capacity, uint32_t *size) {
    (void)reply;
    (void)capacity;
    assert(request->command == CMD_CAPTURE_START);
    const probe_claim claim = {RES_GPIO, 17, false};
    assert(probe_claim_resources(resources, 3, &claim, 1));
    *size = 0;
    return 0;
}

static void check_passive_icp_capture(void) {
    probe_state state = {.runtime_pinout = true, .pinout_mask = 1u,
                         .pinout_swdio = 16, .pinout_swclk = 17, .pinout_reset = 15,
                         .debug_protocol = PROBE_DEBUG_NUVOTON_ICP,
                         .capture_command = mock_passive_capture, .icp_command = mock_icp_swap_cmd};
    uint8_t request[13] = {0};
    probe_put32(request + 6, 0x38000);
    request[10] = 1;
    request[11] = 17;
    request[12] = 32;
    assert(dispatch(&state, CMD_CAPTURE_START, request, sizeof request) == STATUS_DENIED);
    assert(probe_authorize(&state.session, PROBE_OBSERVE, 5000, 0));
    assert(!dispatch(&state, CMD_CAPTURE_START, request, sizeof request));
    uint8_t lease[4];
    probe_put32(lease, 5000);
    assert(dispatch(&state, CMD_ICP_BEGIN, lease, sizeof lease) == STATUS_DENIED);
    assert(dispatch(&state, CMD_OCD_BEGIN, lease, sizeof lease) == STATUS_DENIED);
    probe_put32(request + 6, 0x38002);
    assert(dispatch(&state, CMD_CAPTURE_START, request, sizeof request) == STATUS_DENIED);
    probe_put32(request + 6, 0x38000);
    state.debug_protocol = PROBE_DEBUG_ARM;
    assert(dispatch(&state, CMD_CAPTURE_START, request, sizeof request) == STATUS_DENIED);
}

static void check_auto_swap(void) {
    probe_state state = {.runtime_pinout = true,
                         .pinout_swdio = 16,
                         .pinout_swclk = 17,
                         .pinout_reset = 15,
                         .debug_protocol = PROBE_DEBUG_NUVOTON_ICP,
                         .debug_interfaces = PROBE_DEBUG_MASTER,
                         .icp_command = mock_icp_swap_cmd};
    probe_reply reply;
    const probe_packet caps_req = {PROBE_VERSION, 0, CMD_CAPABILITIES, 1, 0, NULL};
    probe_dispatch(&state, &caps_req, &reply, 0);
    assert(!(reply.packet.flags & PROBE_ERROR));
    reply.data[reply.packet.size] = 0;
    assert(strstr((const char *)reply.data, "\"autoSwap\":true") != NULL);

    uint8_t bad_flag[1] = {2};
    assert(dispatch(&state, CMD_AUTO_SWAP, bad_flag, 1) == STATUS_INVALID);
    uint8_t enable[1] = {1};
    const probe_packet enable_req = {PROBE_VERSION, 0, CMD_AUTO_SWAP, 2, 1, enable};
    probe_dispatch(&state, &enable_req, &reply, 0);
    assert(!(reply.packet.flags & PROBE_ERROR) && reply.packet.size == 2 &&
           reply.data[0] == 1 && reply.data[1] == 0 && state.auto_swap_pins);

    /* Nuvoton ICP native kernel auto-swap + session retention */
    uint8_t lease[4];
    probe_put32(lease, 5000);
    mock_icp_respond_on_17_16 = true;
    const probe_packet icp_begin = {PROBE_VERSION, 0, CMD_ICP_BEGIN, 3, 4, lease};
    probe_dispatch(&state, &icp_begin, &reply, 100);
    assert(!(reply.packet.flags & PROBE_ERROR) && reply.packet.size == 3);
    assert(state.pinout_swdio == 17 && state.pinout_swclk == 16 && state.auto_swap_active);
    /* Subsequent session keeps swapped pins without needing another swap */
    assert(!dispatch(&state, CMD_RELEASE, NULL, 0));
    probe_dispatch(&state, &icp_begin, &reply, 200);
    assert(!(reply.packet.flags & PROBE_ERROR) && mock_icp_last_dio == 17 && mock_icp_last_clk == 16);
    assert(!dispatch(&state, CMD_RELEASE, NULL, 0));

    /* Double failure restores original pins */
    state.pinout_swdio = 16;
    state.pinout_swclk = 17;
    state.auto_swap_active = false;
    mock_icp_respond_on_17_16 = false;
    assert(dispatch(&state, CMD_ICP_BEGIN, lease, 4) == STATUS_ICP_NO_RESPONSE);
    assert(state.pinout_swdio == 16 && state.pinout_swclk == 17 && !state.auto_swap_active);

#if PROBE_PROFILE_CONNECTED
    /* Arm SWD native kernel auto-swap on DPIDR read + session retention */
    probe_state swd_state = {.runtime_pinout = true,
                             .pinout_swdio = 16,
                             .pinout_swclk = 17,
                             .debug_protocol = PROBE_DEBUG_ARM,
                             .debug_interfaces = PROBE_DEBUG_MASTER,
                             .swd_command = mock_swd_swap_cmd,
                             .swd_swap_active = mock_swd_swap_active};
    assert(!dispatch(&swd_state, CMD_AUTO_SWAP, enable, 1));
    mock_swd_swapped = false;
    mock_swd_swap_calls = 0;
    mock_swd_respond_when_swapped = true;
    assert(!dispatch(&swd_state, CMD_SWD_BEGIN, lease, 4));
    uint8_t dpidr_req[7] = {0, 1, 0, 0, 0, 0, 0};
    const probe_packet dpidr_pkt = {PROBE_VERSION, 0, CMD_SWD_TRANSFER, 10, 7, dpidr_req};
    probe_dispatch(&swd_state, &dpidr_pkt, &reply, 1010);
    assert(!(reply.packet.flags & PROBE_ERROR) && reply.packet.size == 5 &&
           reply.data[0] == PROBE_SWD_OK && probe_get32(reply.data + 1) == UINT32_C(0x0bb11477));
    assert(mock_swd_swapped && mock_swd_swap_calls == 1);
    assert(swd_state.pinout_swdio == 17 && swd_state.pinout_swclk == 16 && swd_state.auto_swap_active);
    /* Next DPIDR read succeeds immediately without swapping again */
    probe_dispatch(&swd_state, &dpidr_pkt, &reply, 1020);
    assert(!(reply.packet.flags & PROBE_ERROR) && reply.data[0] == PROBE_SWD_OK && mock_swd_swap_calls == 1);

    /* Double failure restores SWD pins */
    swd_state.pinout_swdio = 16;
    swd_state.pinout_swclk = 17;
    swd_state.auto_swap_active = false;
    mock_swd_swapped = false;
    mock_swd_swap_calls = 0;
    mock_swd_respond_when_swapped = false;
    probe_dispatch(&swd_state, &dpidr_pkt, &reply, 1030);
    assert(!(reply.packet.flags & PROBE_ERROR) && reply.data[0] == PROBE_SWD_BAD_ACK);
    assert(!mock_swd_swapped && mock_swd_swap_calls == 2);
    assert(swd_state.pinout_swdio == 16 && swd_state.pinout_swclk == 17 && !swd_state.auto_swap_active);
#endif
}

int main(void) {
    check_auto_swap();
    check_uart_reset();
    check_passive_icp_capture();
    check_hil_dispatch();
    check_receiver_policy_dispatch();
    check_swd(false);
    check_swd(true);
    check_swd_ownership();
    check_swd_ap_register();
    check_swd_lease();
    check_swd_dispatch();
    check_swio_dispatch();
    check_fixture_dispatch();
    check_resources();
    check_dispatch();
    check_teardown();
    check_stimulus_dispatch();
    check_cnc_dispatch();
    check_dap();
        check_bootsel();
        probe_state recovery = {.reset_reason = 1, .reset_progress = 3, .recovery_only = true};
        assert(dispatch(&recovery, CMD_STREAM_START, NULL, 0) == STATUS_DENIED);
        assert(dispatch(&recovery, CMD_RECOVER, NULL, 0) == STATUS_DENIED);
        assert(dispatch(&recovery, CMD_SWD_BEGIN, NULL, 0) == STATUS_DENIED);
        assert(!dispatch(&recovery, CMD_INFO, NULL, 0));
        const probe_packet recovery_request = {PROBE_VERSION, 0, CMD_RECOVERY_STATUS, 1, 0, NULL};
        probe_reply recovery_reply;
        probe_dispatch(&recovery, &recovery_request, &recovery_reply, 0);
        assert(recovery_reply.packet.size == 9 && probe_get32(recovery_reply.data) == 1 &&
            probe_get32(recovery_reply.data + 4) == 3 && recovery_reply.data[8] == 1);
    assert(probe_crc32((const uint8_t *)"123456789", 9) == UINT32_C(0xcbf43926));
    uint32_t partial_crc = probe_crc32_extend(0, (const uint8_t *)"1234", 4);
    assert(probe_crc32_extend(partial_crc, (const uint8_t *)"56789", 5) == UINT32_C(0xcbf43926));
    uint8_t payload[PROBE_MAX_PAYLOAD], frame[PROBE_MAX_FRAME];
    memset(payload, 0x7f, sizeof(payload));
    payload[0] = 0;
    payload[770] = 0;
    probe_packet input = {1, 0, 0x0102, 0x12345678, sizeof(payload), payload};
    probe_packet output;
    probe_rx rx = {0};
    size_t size = probe_encode(&input, frame);
    assert(size <= sizeof(frame));
    assert(receive_frame(&rx, frame, size, &output) == PROBE_RX_PACKET);
    assert(output.id == input.id && output.command == input.command);
    assert(output.size == sizeof(payload) && !memcmp(output.payload, payload, sizeof(payload)));
    probe_state state = {0};
    probe_reply reply;
    probe_packet echo = {PROBE_VERSION, 0, CMD_ECHO, 1, sizeof(payload), payload};
    probe_dispatch(&state, &echo, &reply, 0);
    assert(reply.packet.flags == PROBE_RESPONSE && reply.packet.size == sizeof(payload));
    uint8_t echo_frame[PROBE_MAX_FRAME];
    size_t echo_size = probe_encode(&reply.packet, echo_frame);
    assert(echo_size && echo_size <= sizeof(echo_frame));
    assert(receive_frame(&rx, echo_frame, echo_size, &output) == PROBE_RX_PACKET);
    assert(output.size == sizeof(payload) && !memcmp(output.payload, payload, sizeof(payload)));
    ++echo.size;
    probe_dispatch(&state, &echo, &reply, 0);
    assert(reply.packet.flags & PROBE_ERROR);
    assert(reply.packet.size == 2 && reply.packet.payload == reply.data && probe_get16(reply.data) == STATUS_INVALID);
    frame[2] ^= 0x80;
    assert(receive_frame(&rx, frame, size, &output) == PROBE_RX_INVALID);
    frame[2] ^= 0x80;
    for (size_t index = 0; index < 3 * sizeof(frame); ++index) {
        assert(probe_receive(&rx, 1, &output) == PROBE_RX_MORE);
    }
    assert(probe_receive(&rx, 0, &output) == PROBE_RX_INVALID);
    assert(receive_frame(&rx, frame, size, &output) == PROBE_RX_PACKET);
    return 0;
}
