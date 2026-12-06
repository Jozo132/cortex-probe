#include "profile_a_input.h"

bool probe_profile_a_inputs_locked(uint32_t channels, uint32_t lock_a, uint32_t lock_b) {
    if (!channels || (channels & ~UINT32_C(0xffff))) return false;
    uint32_t need_a = channels & 0x7ffu;
    uint32_t need_b = ((channels & 0x7800u) >> 5) | ((channels & 0x8000u) >> 15);
    return (!need_a || (lock_a & (0x10000u | need_a)) == (0x10000u | need_a)) &&
           (!need_b || (lock_b & (0x10000u | need_b)) == (0x10000u | need_b));
}

bool probe_profile_a_encoder_receivers(uint32_t channels, uint32_t lock_a, uint32_t lock_b,
                                       uint32_t crl_a, uint32_t crl_b) {
    if (!channels || (channels & ~PROBE_PROFILE_A_ENCODER_MASK)) return false;
    const uint32_t pairs[] = {0x0003, 0x00c0, 0x1800};
    for (unsigned axis = 0; axis < sizeof pairs / sizeof pairs[0]; ++axis)
        if ((channels & pairs[axis]) && (channels & pairs[axis]) != pairs[axis]) return false;
    uint32_t need_a = channels & 0xc3u, need_b = (channels >> 5) & 0xc0u;
    if ((need_a && (lock_a & (0x10000u | need_a)) != (0x10000u | need_a)) ||
        (need_b && (lock_b & (0x10000u | need_b)) != (0x10000u | need_b))) return false;
    return probe_profile_a_receivers_valid(channels, crl_a, 0, crl_b, 0, false);
}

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