#include "receiver_policy.h"
#include "protocol/wire.h"

bool probe_receiver_policy_parse(probe_receiver_policy *policy, const uint8_t *data, size_t size) {
    if (!policy || !data || size < 4 || data[0] < 1 || data[0] > 2 ||
        !data[1] || data[1] > PROBE_RECEIVER_MAX_RULES) return false;
    bool wide = data[0] == 2;
    unsigned header = wide ? 6 : 4;
    if (size != header + 16u * data[1]) return false;
    probe_receiver_policy candidate = {
        .channels = wide ? probe_get32(data + 2) : probe_get16(data + 2), .count = data[1]
    };
    if (candidate.channels & ~UINT32_C(0x3ffff)) return false;
    uint32_t inputs = 0, protection = 0;
    bool identity = false;
    if (!candidate.channels) return false;
    for (unsigned index = 0; index < candidate.count; ++index) {
        const uint8_t *entry = data + header + 16u * index;
        probe_receiver_rule *rule = &candidate.rules[index];
        rule->address = probe_get32(entry);
        rule->mask = probe_get32(entry + 4);
        rule->expected = probe_get32(entry + 8);
        rule->channels = probe_get16(entry + 12) | (wide ? (uint32_t)entry[14] << 16 : 0);
        rule->kind = entry[wide ? 15 : 14];
        if ((rule->address & 3u) || !rule->mask || (rule->expected & ~rule->mask) || (!wide && entry[15]) ||
            (rule->channels & ~candidate.channels)) return false;
        if (rule->kind == PROBE_RECEIVER_IDENTITY && !rule->channels) identity = true;
        else if (rule->kind == PROBE_RECEIVER_INPUT && rule->channels) inputs |= rule->channels;
        else if (rule->kind == PROBE_RECEIVER_PROTECTION && rule->channels) protection |= rule->channels;
        else return false;
    }
    if (!identity || inputs != candidate.channels || protection != candidate.channels) return false;
    *policy = candidate;
    return true;
}

bool probe_receiver_policy_check(const probe_receiver_policy *policy, uint32_t channels,
                                 probe_receiver_read read, void *context) {
    if (!policy || !channels || (channels & ~policy->channels) || !read) return false;
    for (unsigned index = 0; index < policy->count; ++index) {
        const probe_receiver_rule *rule = &policy->rules[index];
        if (rule->kind != PROBE_RECEIVER_IDENTITY && !(rule->channels & channels)) continue;
        uint32_t value;
        if (!read(context, rule->address, &value) || (value & rule->mask) != rule->expected) return false;
    }
    return true;
}
