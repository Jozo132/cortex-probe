#ifndef PROBE_PROFILE_A_INPUT_H
#define PROBE_PROFILE_A_INPUT_H

#include <stdbool.h>
#include <stdint.h>

enum { PROBE_PROFILE_A_ENCODER_MASK = 0x18c3 };
bool probe_profile_a_encoder_receivers(uint32_t channels, uint32_t lock_a, uint32_t lock_b,
                                       uint32_t crl_a, uint32_t crl_b);

bool probe_profile_a_inputs_valid(uint32_t channels, uint32_t gpioa_crl, uint32_t gpioa_crh,
                                  uint32_t gpiob_crl, uint32_t gpiob_crh);
bool probe_profile_a_inputs_locked(uint32_t channels, uint32_t lock_a, uint32_t lock_b);
bool probe_profile_a_receivers_valid(uint32_t channels, uint32_t gpioa_crl, uint32_t gpioa_crh,
                                    uint32_t gpiob_crl, uint32_t gpiob_crh, bool analog);

#endif