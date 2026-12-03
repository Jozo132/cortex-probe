#include "pio_dma.h"

#include "hardware/dma.h"

bool probe_pio_dma_claim(probe_resources *resources, probe_pio_dma *lease, uint8_t owner,
                        const pio_program_t *program, uint sm_count, uint dma_count,
                        const probe_claim *extra, size_t count) {
    enum { EXTRA_LIMIT = 32 };
    if (lease->pio || !owner || owner > 32 || !program || !program->length || program->length > 32 ||
        !sm_count || sm_count > PROBE_ENGINE_SMS || dma_count > PROBE_ENGINE_DMA ||
        count > EXTRA_LIMIT || (count && !extra)) return false;
    for (size_t slot = 0; slot < PROBE_RESOURCE_SLOTS; ++slot) {
        if (resources->driver[slot] == owner || (resources->observers[slot] & (UINT32_C(1) << (owner - 1)))) return false;
    }
    probe_pio_dma candidate = {.owner = owner, .program = program};
    while (candidate.dma_count < dma_count) {
        int channel = dma_claim_unused_channel(false);
        if (channel < 0) break;
        candidate.channels[candidate.dma_count++] = (uint)channel;
    }
    PIO const blocks[] = {pio0, pio1, pio2};
    for (uint block = 0; candidate.dma_count == dma_count && block < 3; ++block) {
        PIO pio = blocks[block];
        while (candidate.sm_count < sm_count) {
            int sm = pio_claim_unused_sm(pio, false);
            if (sm < 0) break;
            candidate.sms[candidate.sm_count++] = (uint)sm;
        }
        int offset = candidate.sm_count == sm_count ? pio_add_program(pio, program) : -1;
        if (offset >= 0) {
            probe_claim claims[PROBE_ENGINE_SMS + PROBE_ENGINE_DMA + 32 + EXTRA_LIMIT];
            size_t used = 0;
            for (uint index = 0; index < sm_count; ++index) {
                claims[used++] = (probe_claim){RES_PIO_SM, (uint8_t)(block * 4 + candidate.sms[index]), true};
            }
            for (uint index = 0; index < dma_count; ++index) {
                claims[used++] = (probe_claim){RES_DMA, (uint8_t)candidate.channels[index], true};
            }
            for (uint word = 0; word < program->length; ++word) {
                claims[used++] = (probe_claim){RES_PIO_WORD, (uint8_t)(block * 32 + offset + word), true};
            }
            for (size_t index = 0; index < count; ++index) claims[used++] = extra[index];
            if (probe_claim_resources(resources, owner, claims, used)) {
                candidate.pio = pio;
                candidate.offset = (uint)offset;
                *lease = candidate;
                return true;
            }
            pio_remove_program(pio, program, (uint)offset);
        }
        while (candidate.sm_count) pio_sm_unclaim(pio, candidate.sms[--candidate.sm_count]);
    }
    while (candidate.dma_count) dma_channel_unclaim(candidate.channels[--candidate.dma_count]);
    return false;
}

void probe_pio_dma_release(probe_resources *resources, probe_pio_dma *lease) {
    if (!lease->pio) return;
    for (uint index = 0; index < lease->sm_count; ++index) pio_sm_set_enabled(lease->pio, lease->sms[index], false);
    for (uint index = 0; index < lease->dma_count; ++index) {
        hw_clear_bits(&dma_channel_hw_addr(lease->channels[index])->al1_ctrl, DMA_CH0_CTRL_TRIG_EN_BITS);
    }
    for (uint index = 0; index < lease->dma_count; ++index) dma_channel_cleanup(lease->channels[index]);
    for (uint index = 0; index < lease->sm_count; ++index) pio_sm_clear_fifos(lease->pio, lease->sms[index]);
    pio_remove_program(lease->pio, lease->program, lease->offset);
    for (uint index = 0; index < lease->sm_count; ++index) pio_sm_unclaim(lease->pio, lease->sms[index]);
    for (uint index = 0; index < lease->dma_count; ++index) dma_channel_unclaim(lease->channels[index]);
    probe_release_resources(resources, lease->owner);
    *lease = (probe_pio_dma){0};
}