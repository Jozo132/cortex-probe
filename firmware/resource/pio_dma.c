#include "pio_dma.h"

#include "hardware/dma.h"

bool probe_pio_dma_claim(probe_resources *resources, probe_pio_dma *lease, uint8_t owner,
                        const pio_program_t *program, const probe_claim *extra, size_t count) {
    enum { EXTRA_LIMIT = 32 };
    if (lease->pio || !program || !program->length || program->length > 32 ||
        count > EXTRA_LIMIT || (count && !extra)) return false;
    int channel = dma_claim_unused_channel(false);
    if (channel < 0) return false;
    PIO const blocks[] = {pio0, pio1, pio2};
    for (uint block = 0; block < 3; ++block) {
        PIO pio = blocks[block];
        int sm = pio_claim_unused_sm(pio, false);
        if (sm < 0) continue;
        int offset = pio_add_program(pio, program);
        if (offset >= 0) {
            probe_claim claims[2 + 32 + EXTRA_LIMIT] = {{RES_PIO_SM, (uint8_t)(block * 4 + sm), true},
                {RES_DMA, (uint8_t)channel, true}};
            size_t used = 2;
            for (uint word = 0; word < program->length; ++word) {
                claims[used++] = (probe_claim){RES_PIO_WORD, (uint8_t)(block * 32 + offset + word), true};
            }
            for (size_t index = 0; index < count; ++index) claims[used++] = extra[index];
            if (probe_claim_resources(resources, owner, claims, used)) {
                *lease = (probe_pio_dma){pio, (uint)sm, (uint)channel, (uint)offset, owner, program};
                return true;
            }
            pio_remove_program(pio, program, (uint)offset);
        }
        pio_sm_unclaim(pio, (uint)sm);
    }
    dma_channel_unclaim((uint)channel);
    return false;
}

void probe_pio_dma_release(probe_resources *resources, probe_pio_dma *lease) {
    if (!lease->pio) return;
    pio_sm_set_enabled(lease->pio, lease->sm, false);
    dma_channel_cleanup(lease->channel);
    pio_sm_clear_fifos(lease->pio, lease->sm);
    pio_remove_program(lease->pio, lease->program, lease->offset);
    pio_sm_unclaim(lease->pio, lease->sm);
    dma_channel_unclaim(lease->channel);
    probe_release_resources(resources, lease->owner);
    *lease = (probe_pio_dma){0};
}