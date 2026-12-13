#include "hil/stream.h"
#include "macro/module.h"
#include "pico/time.h"
#include <string.h>
#include "resource/pio_dma.h"
#include "swd/master.h"
#include "hardware/clocks.h"
#include "hardware/dma.h"
#include "hardware/gpio.h"
#include "hardware/sync.h"
#include "stream.pio.h"

enum { TX_OWNER = 19, RX_OWNER = 20, RING = 1024, RELOAD = 1u << 24 };
static volatile uint32_t samples[4][RING] __attribute__((aligned(RING * 4)));
static uint32_t words[MODULE_STREAM_WORDS];
static volatile uint32_t receipt;
static uint32_t quarter_ticks[MODULE_STREAM_BATCH];

typedef struct {
    uint32_t read, initial, limit, port;
    bool known, level;
} source;

static struct {
    probe_pio_dma tx, rx;
    uint64_t epoch;
    uint32_t issued, mask;
    source inputs[4];
    bool reserved, cancelled, lost, reverse_output;
} stream;

static uint32_t progress(uint channel) {
    // RP2350 self-trigger reload. The same modulus covers the transient
    // zero count and a newly reloaded channel.
    return (-dma_channel_hw_addr(channel)->transfer_count) & (RELOAD - 1);
}

static uint32_t pending(void) {
    if (stream.cancelled) return 0;
    return (stream.issued - progress(stream.tx.channels[1])) & (RELOAD - 1);
}

static uint32_t *reserve(void) {
    if (stream.cancelled || dma_channel_is_busy(stream.tx.channels[0])) return NULL;
    stream.reserved = true;
    return words;
}

static bool submit(uint32_t count) {
    if (!stream.reserved || !count || count > MODULE_STREAM_WORDS || stream.cancelled) return false;
    stream.reserved = false;
    if (stream.reverse_output) {
        for (uint32_t i = 0; i < count; ++i) {
            uint32_t word = words[i];
            words[i] = ((word & UINT32_C(0x55555555)) << 1) |
                       ((word & UINT32_C(0xaaaaaaaa)) >> 1);
        }
    }
    stream.issued += count;
    __dmb();
    dma_channel_transfer_from_buffer_now(stream.tx.channels[0], words, count);
    return true;
}

static void cancel(uint32_t idle_pair) {
    if (stream.cancelled) return;
    stream.cancelled = true;
    // Leave the active hold alone. Discard future words and park on the
    // next pull. Cancellation is terminal. Receipt counts are no longer used.
    dma_channel_abort(stream.tx.channels[0]);
    PIO pio = stream.tx.pio;
    uint sm = stream.tx.sms[0];
    hw_xor_bits(&pio->sm[sm].shiftctrl, PIO_SM0_SHIFTCTRL_FJOIN_TX_BITS);
    hw_xor_bits(&pio->sm[sm].shiftctrl, PIO_SM0_SHIFTCTRL_FJOIN_TX_BITS);
    pio_sm_put(pio, sm, idle_pair & 3);
}

bool module_stream_active(void) { return stream.tx.pio != NULL; }

void module_stream_stop(probe_resources *resources) {
    if (!module_stream_active()) return;
    stream.cancelled = true;
    pio_sm_set_enabled(stream.tx.pio, stream.tx.sms[0], false);
    pio_sm_set_pindirs_with_mask(stream.tx.pio, stream.tx.sms[0], 0, stream.mask);
    probe_pio_dma_release(resources, &stream.rx);
    probe_pio_dma_release(resources, &stream.tx);
    memset(&stream, 0, sizeof stream);
}

static void receive(probe_pio_dma *engine, uint index, uint channel, volatile uint32_t *dest, bool ring) {
    uint sm = engine->sms[index];
    dma_channel_config c = dma_channel_get_default_config(channel);
    channel_config_set_read_increment(&c, false);
    channel_config_set_write_increment(&c, ring);
    if (ring) channel_config_set_ring(&c, true, 12);
    channel_config_set_dreq(&c, pio_get_dreq(engine->pio, sm, false));
    channel_config_set_transfer_data_size(&c, DMA_SIZE_32);
    dma_channel_configure(channel, &c, dest, &engine->pio->rxf[sm],
                          dma_encode_transfer_count_with_self_trigger(RELOAD), true);
}

uint16_t module_stream_start(probe_session *session, const uint8_t *manifest, const probe_hil_route *route) {
    unsigned first, inputs = 0, outputs = 0;
    uint8_t output_pins[2];
    uint8_t capture[4];
    if (module_stream_active() || session->mode != PROBE_COOPERATIVE) return STATUS_DENIED;
    if (!route || route->port_count != manifest[52]) return STATUS_INVALID;
    for (unsigned i = 0; i < manifest[52]; ++i) {
        if (probe_get32(manifest + 80 + i * 20) == MACRO_V3_CAPTURE) {
            if (inputs == 4) return STATUS_INVALID;
            stream.inputs[inputs].port = i;
            capture[inputs++] = route->endpoint_gpio[i];
        } else {
            if (outputs == 2) return STATUS_INVALID;
            output_pins[outputs++] = route->endpoint_gpio[i];
        }
    }
    uint32_t hz = clock_get_hz(clk_sys);
    if (outputs != 2 ||
        (output_pins[0] + 1 != output_pins[1] && output_pins[1] + 1 != output_pins[0]) ||
        hz % 6000000 || hz % 1000000) return STATUS_INVALID;
    first = output_pins[0] < output_pins[1] ? output_pins[0] : output_pins[1];
    if (first >= 15) return STATUS_INVALID;
    stream.reverse_output = output_pins[0] > output_pins[1];
    if (!probe_swd_master_stream_grant(session, 3u << first)) return STATUS_DENIED;
    probe_resources *r = &session->resources;
    if (!probe_pio_dma_claim(r, &stream.tx, TX_OWNER, &module_pairs_program, 1, 2, NULL, 0))
        return STATUS_CONFLICT;
    stream.mask = 3u << first;
    PIO pio = stream.tx.pio;
    uint sm = stream.tx.sms[0], tx = stream.tx.channels[0];
    pio_sm_config cfg = module_pairs_program_get_default_config(stream.tx.offset);
    sm_config_set_out_pins(&cfg, first, 2);
    sm_config_set_out_shift(&cfg, true, false, 32);
    sm_config_set_clkdiv_int_frac8(&cfg, hz / 6000000, 0);
    if (pio_sm_init(pio, sm, stream.tx.offset, &cfg)) goto fail;
    pio_sm_set_pins_with_mask(pio, sm, 0, stream.mask);
    if (pio_sm_set_consecutive_pindirs(pio, sm, first, 2, true)) goto fail;
    dma_channel_config c = dma_channel_get_default_config(tx);
    channel_config_set_dreq(&c, pio_get_dreq(pio, sm, true));
    channel_config_set_read_increment(&c, true);
    channel_config_set_write_increment(&c, false);
    dma_channel_configure(tx, &c, &pio->txf[sm], words, 0, false);
    receive(&stream.tx, 0, stream.tx.channels[1], &receipt, false);

    if (inputs) {
        probe_pio_dma *rx = &stream.rx;
        if (!probe_pio_dma_claim(r, rx, RX_OWNER, &module_changes_program, inputs, inputs, NULL, 0)) goto fail;
        uint32_t mask = 0;
        for (unsigned i = 0; i < inputs; ++i) {
            uint machine = rx->sms[i];
            cfg = module_changes_program_get_default_config(rx->offset);
            sm_config_set_jmp_pin(&cfg, capture[i]);
            sm_config_set_fifo_join(&cfg, PIO_FIFO_JOIN_RX);
            // 16 MHz, four cycles per sample.
            uint div = (hz / 1000000) * 16;
            sm_config_set_clkdiv_int_frac8(&cfg, div >> 8, div & 255);
            if (pio_sm_init(rx->pio, machine, rx->offset, &cfg)) goto fail;
            receive(rx, i, rx->channels[i], samples[i], true);
            mask |= 1u << machine;
        }
        rx->pio->fdebug = mask << PIO_FDEBUG_RXSTALL_LSB;
        stream.epoch = time_us_64();
        pio_enable_sm_mask_in_sync(rx->pio, mask);
    }
    instance.services.features |= MODULE_STREAM | (inputs ? MODULE_EDGES : 0);
    instance.services.reserve = reserve;
    instance.services.submit = submit;
    instance.services.pending = pending;
    instance.services.cancel = cancel;
    instance.services.drain = module_stream_poll;
    instance.context.edges = instance.edges;
    instance.context.edge_ticks = quarter_ticks;
    return 0;
fail:
    module_stream_stop(r);
    return STATUS_CONFLICT;
}

// Called with the drive alarm armed, interrupts masked and first outputs
// still inhibited. Never change the mux on subsequent submissions.
void module_stream_route(void) {
    for (unsigned i = 0; i < 16; ++i)
        if (stream.mask & (1u << i)) pio_gpio_init(stream.tx.pio, i);
    pio_sm_set_enabled(stream.tx.pio, stream.tx.sms[0], true);
}

static bool snapshot(void) {
    probe_pio_dma *rx = &stream.rx;
    instance.context.edge_count = 0;
    if (!rx->pio) return true;
    uint64_t elapsed = time_us_64() - stream.epoch;
    instance.context.stream_us = elapsed;
    unsigned total = 0, active = 0, only = 0;
    for (unsigned i = 0; i < rx->sm_count; ++i) {
        source *s = &stream.inputs[i];
        if (rx->pio->fdebug & (1u << (PIO_FDEBUG_RXSTALL_LSB + rx->sms[i]))) return false;
        s->initial = s->read;
        s->limit = progress(rx->channels[i]);
        uint32_t n = (s->limit - s->read) & (RELOAD - 1);
        if (n >= RING) return false;
        if (n) { ++active; only = i; }
        total += n;
    }
    unsigned capacity = sizeof instance.edges / sizeof instance.edges[0];
    if (total > capacity) total = capacity;
    __dmb();
    // Extend the free-running quarter-microsecond counters from a common
    // epoch. Compare in 32 bits relative to the snapshot. Only select
    // between streams with unread words, never sort the entire batch.
    const uint64_t ticks = elapsed * 4;
    unsigned j = 0;
    // A burst on one pin with the other inputs static needs no merge.
    // Decode directly from the ring in order, committing one cursor.
    if (active == 1 && stream.inputs[only].known) {
        source *s = &stream.inputs[only];
        unsigned read = s->read, level = s->level, port = s->port;
        for (; j < total; ++j) {
            uint32_t tick = 1u - samples[only][(read+j) & (RING-1)];
            uint64_t stamp = ticks + (int32_t)(tick - (uint32_t)ticks);
            quarter_ticks[j] = tick;
            level ^= 1;
            instance.edges[j] = (module_edge){(stamp + 2) >> 2, port, level};
        }
        s->level = level;
        s->read = (read + total) & (RELOAD-1);
    }
    for (; j < total; ++j) {
        uint32_t best = 0;
        source *selected = NULL;
        for (unsigned i = 0; i < rx->sm_count; ++i) {
            source *s = &stream.inputs[i];
            if (s->read == s->limit) continue;
            uint32_t word = samples[i][s->read & (RING - 1)];
            if (!s->known) {
                if (word > 1) return false;
                selected = s;
                selected->level = word;
                best = 0;
                break;
            }
            uint32_t stamp = ~word + 2u;
            if (!selected || (int32_t)(stamp-best) < 0) {
                selected = s;
                best = stamp;
            }
        }
        if (!selected) return false;
        uint64_t stamp = selected->known ? ticks + (int32_t)(best - (uint32_t)ticks) : 0;
        if (selected->known) selected->level = !selected->level;
        selected->known = true;
        selected->read = (selected->read + 1) & (RELOAD - 1);
        quarter_ticks[j] = best;
        instance.edges[j] = (module_edge){(stamp + 2) >> 2, selected->port, selected->level};
    }
    // A producer can lap the consumer during the merge. Refuse the
    // snapshot if any word might have been overwritten before copying.
    __dmb();
    for (unsigned i=0; i<rx->sm_count; ++i) {
        uint32_t produced = progress(rx->channels[i]);
        if (((produced - stream.inputs[i].initial) & (RELOAD-1)) >= RING) return false;
    }
    instance.context.edge_count = total;
    return true;
}

bool module_stream_poll(void) {
    if (stream.lost || !snapshot()) stream.lost = true;
    return !stream.lost;
}
