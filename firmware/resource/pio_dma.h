#ifndef PROBE_PIO_DMA_H
#define PROBE_PIO_DMA_H

#include "resource/manager.h"
#include "hardware/pio.h"

typedef struct {
    PIO pio;
    uint sm, channel, offset;
    uint8_t owner;
    const pio_program_t *program;
} probe_pio_dma;

bool probe_pio_dma_claim(probe_resources *resources, probe_pio_dma *lease, uint8_t owner,
                        const pio_program_t *program, const probe_claim *extra, size_t count);
void probe_pio_dma_release(probe_resources *resources, probe_pio_dma *lease);

#endif