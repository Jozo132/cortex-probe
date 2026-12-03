#ifndef PROBE_RESOURCE_MANAGER_H
#define PROBE_RESOURCE_MANAGER_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

typedef enum {
    RES_GPIO, RES_PIO_SM, RES_PIO_WORD, RES_DMA, RES_UART, RES_SPI, RES_I2C,
    RES_PWM, RES_IRQ, RES_BUFFER, RES_TIMER, RES_DEBUG, RES_COUNT
} probe_resource_kind;

typedef struct {
    probe_resource_kind kind;
    uint8_t index;
    bool exclusive;
} probe_claim;

enum { PROBE_RESOURCE_SLOTS = 30 + 12 + 96 + 16 + 2 + 2 + 2 + 12 + 52 + 2 + 8 + 1 };

typedef struct {
    uint32_t observers[PROBE_RESOURCE_SLOTS];
    uint8_t driver[PROBE_RESOURCE_SLOTS];
} probe_resources;

bool probe_claim_resources(probe_resources *resources, uint8_t owner,
                           const probe_claim *claims, size_t count);
void probe_release_resources(probe_resources *resources, uint8_t owner);

#endif