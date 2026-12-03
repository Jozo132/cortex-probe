#ifndef PROBE_PIO_DMA_H
#define PROBE_PIO_DMA_H

#include "resource/manager.h"
#include "hardware/pio.h"

enum { PROBE_ENGINE_SMS = 4, PROBE_ENGINE_DMA = 16 };
typedef struct {
    PIO pio;
    uint sms[PROBE_ENGINE_SMS], channels[PROBE_ENGINE_DMA], offset;
    uint sm_count, dma_count;
    uint8_t owner;
    const pio_program_t *program;
} probe_pio_dma;

bool probe_pio_dma_claim(probe_resources *resources, probe_pio_dma *lease, uint8_t owner,
                        const pio_program_t *program, uint sm_count, uint dma_count,
                        const probe_claim *extra, size_t count);
void probe_pio_dma_release(probe_resources *resources, probe_pio_dma *lease);

#endif