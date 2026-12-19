#include "swd/receiver_policy.h"
#include "protocol/wire.h"

#include <assert.h>
#include <string.h>

static bool read_register(void *context, uint32_t address, uint32_t *value) {
    const uint32_t *registers = context;
    if (address < 0x1000 || address >= 0x100c || (address & 3)) return false;
    *value = registers[(address - 0x1000) / 4];
    return true;
}

static void rule(uint8_t *data, unsigned index, uint32_t address, uint32_t mask,
                 uint32_t expected, uint16_t channels, uint8_t kind) {
    uint8_t *entry = data + 4 + 16 * index;
    probe_put32(entry, address);
    probe_put32(entry + 4, mask);
    probe_put32(entry + 8, expected);
    probe_put16(entry + 12, channels);
    entry[14] = kind;
}

int main(void) {
    uint8_t data[52] = {1, 3, 3, 0};
    rule(data, 0, 0x1000, 0xff, 0x42, 0, PROBE_RECEIVER_IDENTITY);
    rule(data, 1, 0x1004, 0xff, 0x44, 3, PROBE_RECEIVER_INPUT);
    rule(data, 2, 0x1008, 3, 3, 3, PROBE_RECEIVER_PROTECTION);
    probe_receiver_policy policy;
    const uint32_t valid[] = {0x42, 0x44, 3};
    const uint32_t unlocked[] = {0x42, 0x44, 1};
    const uint32_t wrong_identity[] = {0x43, 0x44, 3};
    const uint32_t wrong_input[] = {0x42, 0x45, 3};
    assert(probe_receiver_policy_parse(&policy, data, sizeof data));
    assert(probe_receiver_policy_check(&policy, 1, read_register, (void *)valid));
    assert(!probe_receiver_policy_check(&policy, 3, read_register, (void *)unlocked));
    assert(!probe_receiver_policy_check(&policy, 1, read_register, (void *)wrong_identity));
    assert(!probe_receiver_policy_check(&policy, 1, read_register, (void *)wrong_input));
    assert(!probe_receiver_policy_check(&policy, 4, read_register, (void *)valid));
    assert(!probe_receiver_policy_check(&policy, 1, NULL, (void *)valid));
    policy.rules[0].address = 0x2000;
    assert(!probe_receiver_policy_check(&policy, 1, read_register, (void *)valid));
    assert(probe_receiver_policy_parse(&policy, data, sizeof data));
    data[50] = PROBE_RECEIVER_INPUT;
    assert(!probe_receiver_policy_parse(&policy, data, sizeof data));
    assert(probe_receiver_policy_check(&policy, 1, read_register, (void *)valid));
    data[50] = PROBE_RECEIVER_PROTECTION;
    data[51] = 1;
    assert(!probe_receiver_policy_parse(&policy, data, sizeof data));
    data[51] = 0;
    assert(!probe_receiver_policy_parse(&policy, data, sizeof data - 1));
    uint8_t wide[54] = {2, 3};
    probe_put32(wide + 2, 0x30000);
    for (unsigned index = 0; index < 3; ++index) {
        uint8_t *entry = wide + 6 + 16 * index;
        const uint8_t *legacy = data + 4 + 16 * index;
        memcpy(entry, legacy, 12);
        entry[14] = index ? 3 : 0;
        entry[15] = legacy[14];
    }
    assert(probe_receiver_policy_parse(&policy, wide, sizeof wide));
    assert(probe_receiver_policy_check(&policy, 0x10000, read_register, (void *)valid));
    assert(!probe_receiver_policy_check(&policy, 0x20000, read_register, (void *)unlocked));
    assert(!probe_receiver_policy_check(&policy, 1, read_register, (void *)valid));
    return 0;
}
