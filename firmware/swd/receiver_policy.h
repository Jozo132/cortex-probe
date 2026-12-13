#ifndef PROBE_RECEIVER_POLICY_H
#define PROBE_RECEIVER_POLICY_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

enum { PROBE_RECEIVER_MAX_RULES = 48, PROBE_RECEIVER_IDENTITY = 0,
       PROBE_RECEIVER_INPUT = 1, PROBE_RECEIVER_PROTECTION = 2 };

typedef struct {
    uint32_t address, mask, expected;
    uint16_t channels;
    uint8_t kind;
} probe_receiver_rule;

typedef struct {
    uint16_t channels;
    uint8_t count;
    probe_receiver_rule rules[PROBE_RECEIVER_MAX_RULES];
} probe_receiver_policy;

typedef bool (*probe_receiver_read)(void *context, uint32_t address, uint32_t *value);

bool probe_receiver_policy_parse(probe_receiver_policy *policy, const uint8_t *data, size_t size);
bool probe_receiver_policy_check(const probe_receiver_policy *policy, uint16_t channels,
                                 probe_receiver_read read, void *context);

#endif