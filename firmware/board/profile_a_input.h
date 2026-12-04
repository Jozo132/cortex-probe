#ifndef PROBE_PROFILE_A_INPUT_H
#define PROBE_PROFILE_A_INPUT_H

#include <stdbool.h>
#include <stdint.h>

bool probe_profile_a_inputs_valid(uint32_t channels, uint32_t gpioa_crl, uint32_t gpioa_crh,
                                  uint32_t gpiob_crl, uint32_t gpiob_crh);
bool probe_profile_a_receivers_valid(uint32_t channels, uint32_t gpioa_crl, uint32_t gpioa_crh,
                                    uint32_t gpiob_crl, uint32_t gpiob_crh, bool analog);

#endif