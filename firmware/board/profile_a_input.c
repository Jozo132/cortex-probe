#include "profile_a_input.h"

bool probe_profile_a_inputs_valid(uint32_t channels, uint32_t gpioa_crl, uint32_t gpioa_crh,
                                  uint32_t gpiob_crl, uint32_t gpiob_crh) {
    return probe_profile_a_receivers_valid(channels, gpioa_crl, gpioa_crh, gpiob_crl, gpiob_crh, false);
}

bool probe_profile_a_receivers_valid(uint32_t channels, uint32_t gpioa_crl, uint32_t gpioa_crh,
                                    uint32_t gpiob_crl, uint32_t gpiob_crh, bool analog) {
    if (!channels || (channels & ~UINT32_C(0xffff))) return false;
    for (unsigned channel = 0; channel < 16; ++channel) {
        if (!(channels & (UINT32_C(1) << channel))) continue;
        const bool port_b = channel >= 11;
        const unsigned pin = channel <= 10 ? channel : channel == 15 ? 0 : channel - 5;
        const uint32_t config = port_b ? (pin < 8 ? gpiob_crl : gpiob_crh) : (pin < 8 ? gpioa_crl : gpioa_crh);
        const uint32_t mode = (config >> (4u * (pin % 8))) & 15u;
        if (mode != 4 && mode != 8 && !(analog && mode == 0)) return false;
    }
    return true;
}