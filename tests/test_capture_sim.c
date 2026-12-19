#include <assert.h>
#include <stdio.h>
#include <string.h>

#include "analyzer/capture.h"
#include "hardware/clocks.h"
#include "hardware/dma.h"
#include "pico/time.h"
#include "resource/pio_dma.h"

enum { WORD_US = 200, BLOCK_WORDS = 128 };
static sim_dma_registers dma_registers;
sim_dma_registers *dma_hw = &dma_registers;
static sim_pio_registers pio_registers;
static uint64_t now;
static uint32_t input_word, pending;
static unsigned macro_starts;
static bool enabled;
static struct {
    uint32_t *dest;
    uint cursor, chain;
    bool busy;
} channels[2];

uint64_t time_us_64(void) { return now; }
uint32_t clock_get_hz(unsigned clock) { assert(clock == clk_sys); return 150000000; }
int pio_sm_init(PIO pio, uint sm, uint pc, const pio_sm_config *config) {
    assert(pio == &pio_registers && sm == 0 && pc == config->wrap_bottom && pc == config->wrap_top);
    return 0;
}
void pio_sm_put(PIO pio, uint sm, uint32_t value) { (void)pio; (void)sm; (void)value; assert(false); }
void pio_sm_set_enabled(PIO pio, uint sm, bool value) { assert(pio == &pio_registers && !sm); enabled = value; }
uint pio_get_dreq(PIO pio, uint sm, bool tx) { assert(pio == &pio_registers && !sm && !tx); return 4; }
void dma_channel_start(uint channel) { assert(channel < 2); channels[channel].busy = true; }
bool dma_channel_is_busy(uint channel) { assert(channel < 2); return channels[channel].busy; }
void dma_channel_configure(uint channel, const dma_channel_config *config, void *dest,
                           const volatile void *source, uint words, bool trigger) {
    assert(channel < 2 && config->chain == (channel ^ 1u) && source == &pio_registers.rxf[0] && !trigger);
    assert(config->dreq == 4 && !config->read_increment && config->write_increment && config->ring_write);
    assert(config->ring_bits == 9 && words == BLOCK_WORDS && ((uintptr_t)dest & 511u) == 0);
    channels[channel].dest = dest;
    channels[channel].chain = config->chain;
}

bool probe_pio_dma_claim(probe_resources *resources, probe_pio_dma *lease, uint8_t owner,
                        const pio_program_t *program, uint sm_count, uint dma_count,
                        const probe_claim *extra, size_t count) {
    assert(!enabled && !lease->pio && sm_count == 1 && dma_count == 2);
    assert(program->length == 1);
    if (program->instructions[0] == 0x4010) assert(count == 17);
    else {
        assert(program->instructions[0] == 0x4000 && count == 3);
        assert(extra[1].index == 16 && extra[2].index == 17);
    }
    if (!probe_claim_resources(resources, owner, extra, count)) return false;
    const probe_claim claims[] = {{RES_PIO_SM, 0, true}, {RES_PIO_WORD, 0, true}, {RES_DMA, 0, true}, {RES_DMA, 1, true}};
    assert(probe_claim_resources(resources, owner, claims, sizeof claims / sizeof claims[0]));
    *lease = (probe_pio_dma){.pio = &pio_registers, .channels = {0, 1}, .sm_count = sm_count,
        .dma_count = dma_count, .owner = owner, .program = program};
    return true;
}

void probe_pio_dma_release(probe_resources *resources, probe_pio_dma *lease) {
    assert(enabled && lease->pio);
    memset(channels, 0, sizeof channels);
    enabled = false;
    probe_release_resources(resources, lease->owner);
    *lease = (probe_pio_dma){0};
}

static uint32_t pattern(uint32_t index) {
    return UINT32_C(0xacd2fffe) | (index & 1u) | ((index & 2u) << 15);
}

static void advance(probe_state *state, uint words) {
    for (uint word = 0; word < words; ++word) {
        now += WORD_US;
        if (!enabled) continue;
        assert(channels[0].busy != channels[1].busy);
        uint channel = channels[0].busy ? 0 : 1;
        channels[channel].dest[channels[channel].cursor++] = pattern(input_word++);
        if (channels[channel].cursor == BLOCK_WORDS) {
            channels[channel].cursor = 0;
            channels[channel].busy = false;
            dma_channel_start(channels[channel].chain);
            pending |= 1u << channel;
        }
        dma_hw->intr = pending;
        probe_capture_service(&state->session.resources);
        if (!enabled) pending = 0;
    }
}

static probe_reply reply;
static uint16_t macro_command(probe_session *session, const probe_gpio_io *gpio, const probe_packet *request,
                              uint8_t *output, uint32_t *size, uint64_t stamp) {
    (void)session; (void)gpio; (void)output; (void)size; (void)stamp;
    assert(request->command == CMD_MACRO_START);
    ++macro_starts;
    return 0;
}

static uint16_t dispatch(probe_state *state, uint16_t command, const uint8_t *payload, uint32_t size) {
    static uint32_t id;
    const probe_packet request = {PROBE_VERSION, 0, command, ++id, size, payload};
    dma_hw->intr = pending;
    probe_dispatch(state, &request, &reply, now);
    assert(reply.packet.id == id);
    uint16_t result = reply.packet.flags & PROBE_ERROR ? probe_get16(reply.data) : 0;
    if (!enabled || (command == CMD_STREAM_START && !result)) {
        pending = pio_registers.fdebug = 0;
    } else if (command == CMD_STREAM_READ && !result && reply.packet.size) {
        assert(dma_hw->intr == (1u << (probe_get32(reply.data) & 1u)));
        pending &= ~dma_hw->intr;
    }
    return result;
}

static void expect_ok(probe_state *state, uint16_t command, uint32_t size) {
    assert(!dispatch(state, command, NULL, 0) && reply.packet.size == size);
}

static void expect_released(const probe_state *state) {
    const probe_resources empty = {0};
    assert(!enabled && !channels[0].busy && !channels[1].busy);
    assert(!memcmp(&state->session.resources, &empty, sizeof empty));
}

static void start(probe_state *state) {
    const uint8_t config[] = {0x10, 0x27, 0, 0, 1, 0, 16};
    input_word = 0;
    assert(!dispatch(state, CMD_STREAM_START, config, sizeof config));
}

int main(void) {
    probe_state state = {.capture_command = probe_capture_command, .quiesce = probe_capture_cancel,
                         .macro_command = macro_command};
    const uint8_t authorize[] = {PROBE_OBSERVE, 0xd0, 7, 0, 0};
    const uint8_t finite[] = {0x10, 0x27, 0, 0, 16, 0, 1, 0, 0, 0, 1};
    assert(!dispatch(&state, CMD_AUTHORIZE, authorize, sizeof authorize));
    uint8_t macro[27] = {0};
    state.runtime_pinout = true;
    assert(dispatch(&state, CMD_MACRO_START, macro, sizeof macro) == STATUS_DENIED && !macro_starts);
    state.pinout_mask = 1u << 1;
    macro[10] = 2;
    assert(dispatch(&state, CMD_MACRO_START, macro, sizeof macro) == STATUS_DENIED && !macro_starts);
    macro[10] = 1;
    assert(!dispatch(&state, CMD_MACRO_START, macro, sizeof macro) && macro_starts == 1);
    uint8_t timed_macro[42] = {0};
    timed_macro[8] = 1;
    timed_macro[9] = 2;
    state.pinout_mask |= 1u << 2;
    state.pinout_outputs = 1u << 2;
    assert(dispatch(&state, CMD_MACRO_START, timed_macro, sizeof timed_macro) == STATUS_DENIED && macro_starts == 1);
    macro[10] = 15;
    assert(dispatch(&state, CMD_MACRO_START, macro, sizeof macro) == STATUS_DENIED && macro_starts == 1);
    state.pinout_mask |= 1u << 15;
    assert(!dispatch(&state, CMD_MACRO_START, macro, sizeof macro) && macro_starts == 2);
    state.runtime_pinout = false;
    assert(!dispatch(&state, CMD_MACRO_START, timed_macro, sizeof timed_macro) && macro_starts == 3);
    start(&state);
    assert(dispatch(&state, CMD_CAPTURE_START, finite, sizeof finite) == STATUS_CONFLICT);
    expect_ok(&state, CMD_STREAM_READ, 0);
    for (uint block = 0; block < 8; ++block) {
        advance(&state, BLOCK_WORDS);
        if (!block) {
            const uint8_t extra[] = {1, 0, 0, 0};
            assert(dispatch(&state, CMD_STREAM_READ, extra, sizeof extra) == STATUS_INVALID);
            const probe_packet request = {PROBE_VERSION, 0, CMD_STREAM_READ, 1, 0, NULL};
            uint8_t short_reply[515];
            memset(short_reply, 0xa5, sizeof short_reply);
            uint32_t size = 0;
            assert(probe_capture_command(&state.session.resources, &request, short_reply, sizeof short_reply, &size) == STATUS_INVALID);
            assert(!size && dma_hw->intr == 1);
            for (size_t byte = 0; byte < sizeof short_reply; ++byte) assert(short_reply[byte] == 0xa5);
        }
        expect_ok(&state, CMD_STREAM_READ, 516);
        assert(probe_get32(reply.data) == block);
        for (uint word = 0; word < BLOCK_WORDS; ++word)
            assert(probe_get32(reply.data + 4 + word * 4) == (pattern(block * BLOCK_WORDS + word) & 0x00010001));
    }
    expect_ok(&state, CMD_STREAM_STATUS, 18);
    assert(reply.data[0] == 1 && probe_get32(reply.data + 10) == 8);
    advance(&state, 70000 / WORD_US);
    expect_ok(&state, CMD_STREAM_STATUS, 18);
    assert(reply.data[0] == 3 && probe_get32(reply.data + 14) == 1);
    expect_released(&state);
    assert(dispatch(&state, CMD_STREAM_READ, NULL, 0) == STATUS_CONFLICT);
    expect_ok(&state, CMD_STREAM_CANCEL, 0);
    start(&state);
    advance(&state, 28000 / WORD_US);
    expect_ok(&state, CMD_STREAM_READ, 516);
    assert(probe_get32(reply.data) == 0);
    expect_ok(&state, CMD_STREAM_CANCEL, 0);
    expect_released(&state);
    start(&state);
    pio_registers.fdebug = 1;
    advance(&state, 1);
    expect_ok(&state, CMD_STREAM_STATUS, 18);
    assert(reply.data[0] == 3 && probe_get32(reply.data + 14) == 1);
    expect_released(&state);
    start(&state);
    assert(probe_expire_state(&state, state.session.deadline_us));
    expect_released(&state);
    const uint8_t wide[] = {0x10, 0x27, 0, 0, 0, 0, 3, 0, 32};
    assert(!dispatch(&state, CMD_AUTHORIZE, authorize, sizeof authorize));
    state.runtime_pinout = true;
    state.pinout_mask = 1u << 16;
    assert(dispatch(&state, CMD_STREAM_START, wide, sizeof wide) == STATUS_DENIED);
    state.pinout_mask |= 1u << 17;
    input_word = 0;
    assert(!dispatch(&state, CMD_STREAM_START, wide, sizeof wide));
    advance(&state, BLOCK_WORDS);
    expect_ok(&state, CMD_STREAM_READ, 516);
    for (uint word = 0; word < BLOCK_WORDS; ++word)
        assert(probe_get32(reply.data + 4 + word * 4) == (pattern(word) & 0x30000));
    expect_ok(&state, CMD_STREAM_CANCEL, 0);
    expect_released(&state);
    puts("native capture simulation: ordered blocks, host stall, restart, RX stall and lease expiry");
    return 0;
}
