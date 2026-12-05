#ifndef TEST_HARDWARE_DMA_H
#define TEST_HARDWARE_DMA_H

#include "pio.h"

typedef struct { volatile uint32_t intr; } sim_dma_registers;
extern sim_dma_registers *dma_hw;
typedef struct { uint chain, dreq, ring_bits; bool read_increment, write_increment, ring_write; } dma_channel_config;
static inline dma_channel_config dma_channel_get_default_config(uint channel) { return (dma_channel_config){.chain = channel}; }
static inline void channel_config_set_read_increment(dma_channel_config *config, bool enabled) { config->read_increment = enabled; }
static inline void channel_config_set_write_increment(dma_channel_config *config, bool enabled) { config->write_increment = enabled; }
static inline void channel_config_set_dreq(dma_channel_config *config, uint dreq) { config->dreq = dreq; }
static inline void channel_config_set_chain_to(dma_channel_config *config, uint chain) { config->chain = chain; }
static inline void channel_config_set_ring(dma_channel_config *config, bool write, uint bits) {
    config->ring_write = write; config->ring_bits = bits;
}
void dma_channel_configure(uint channel, const dma_channel_config *config, void *dest,
                           const volatile void *source, uint words, bool trigger);
void dma_channel_start(uint channel);
bool dma_channel_is_busy(uint channel);

#endif