#ifndef PROBE_WIRE_H
#define PROBE_WIRE_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#if defined(PICO_RP2350) || defined(PICO_ON_DEVICE)
#include "pico.h"
#define PROBE_TIME_CRITICAL(fn) __not_in_flash_func(fn)
#else
#define PROBE_TIME_CRITICAL(fn) fn
#endif

enum {
    PROBE_VERSION = 1,
    PROBE_RESPONSE = 1,
    PROBE_ERROR = 2,
    PROBE_EVENT = 4,
    PROBE_MAX_PAYLOAD = 1024,
    PROBE_MAX_RAW = PROBE_MAX_PAYLOAD + 16,
    PROBE_MAX_FRAME = PROBE_MAX_RAW + PROBE_MAX_RAW / 254 + 2
};

typedef struct {
    uint8_t version, flags;
    uint16_t command;
    uint32_t id, size;
    const uint8_t *payload;
} probe_packet;

typedef struct {
    uint8_t bytes[PROBE_MAX_FRAME - 1];
    uint8_t raw[PROBE_MAX_RAW];
    size_t used;
    bool discard;
} probe_rx;

typedef enum { PROBE_RX_MORE, PROBE_RX_PACKET, PROBE_RX_INVALID } probe_rx_result;

uint16_t probe_get16(const uint8_t *data);
uint32_t probe_get32(const uint8_t *data);
void probe_put16(uint8_t *data, uint16_t value);
void probe_put32(uint8_t *data, uint32_t value);
uint32_t probe_crc32(const uint8_t *data, size_t size);
uint32_t probe_crc32_extend(uint32_t crc, const uint8_t *data, size_t size);
size_t probe_encode(const probe_packet *packet, uint8_t frame[PROBE_MAX_FRAME]);
probe_rx_result probe_receive(probe_rx *rx, uint8_t byte, probe_packet *packet);

#endif