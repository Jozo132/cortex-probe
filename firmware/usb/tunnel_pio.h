#ifndef PROBE_TUNNEL_PIO_H
#define PROBE_TUNNEL_PIO_H

#include "resource/pio_dma.h"
#include "tusb.h"

bool tunnel_pio_begin(probe_resources *resources, probe_pio_dma *engine, uint8_t owner,
                      uint8_t tx, uint8_t rx, const cdc_line_coding_t *line);
void tunnel_pio_configure(probe_pio_dma *engine, uint8_t tx, uint8_t rx, const cdc_line_coding_t *line);
void tunnel_pio_write(probe_pio_dma *engine, const cdc_line_coding_t *line, uint8_t byte);
bool tunnel_pio_read(probe_pio_dma *engine, const cdc_line_coding_t *line, uint8_t *byte);

#endif
