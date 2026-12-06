#include "bench/store.h"
#include "protocol/wire.h"

#include <string.h>

static bool ownership_valid(const bench_ownership *ownership) {
    if (!ownership || !ownership->store || !ownership->store->read || !ownership->store->program) return false;
    const bench_store *store = ownership->store;
    return ownership->marker % BENCH_STORE_SECTOR == 0 && ownership->marker <= UINT32_MAX - BENCH_STORE_SECTOR &&
           store->bank[0] == ownership->marker + BENCH_STORE_SECTOR &&
           store->bank_size >= 2 * BENCH_STORE_SECTOR && store->bank_size % BENCH_STORE_SECTOR == 0 &&
           store->bank[0] <= UINT32_MAX - store->bank_size && store->bank[1] == store->bank[0] + store->bank_size &&
           store->bank[1] <= UINT32_MAX - store->bank_size;
}

bench_result bench_owned(const bench_ownership *ownership, uint8_t page[BENCH_STORE_PAGE]) {
    if (!ownership_valid(ownership) || !page) return BENCH_INVALID;
    const bench_store *store = ownership->store;
    if (!store->read(store->context, ownership->marker, page, BENCH_STORE_PAGE)) return BENCH_IO;
    if (memcmp(page, "BOWN", 4) || probe_get32(page + 4) != 1 || memcmp(page + 8, ownership->serial, 16) ||
        probe_get32(page + 24) != store->bank[0] || probe_get32(page + 28) != store->bank_size ||
        probe_get32(page + 32) != store->module_quota || probe_get32(page + 36) != store->config_quota ||
        probe_get32(page + 72) != probe_crc32(page, 72)) return BENCH_DENIED;
    bool evidence = false;
    for (size_t index = 40; index < 72; ++index) evidence |= page[index] != 0;
    return evidence ? BENCH_OK : BENCH_DENIED;
}

bench_result bench_provision(const bench_ownership *ownership, const uint8_t evidence[32],
                             uint8_t page[BENCH_STORE_PAGE], uint8_t verify[BENCH_STORE_PAGE]) {
    if (!ownership_valid(ownership) || !evidence || !page || !verify || page == verify) return BENCH_INVALID;
    bool has_evidence = false;
    for (size_t index = 0; index < 32; ++index) has_evidence |= evidence[index] != 0;
    if (!has_evidence) return BENCH_INVALID;
    const bench_store *store = ownership->store;
    if (!store->writable) return BENCH_DENIED;
    uint32_t end = store->bank[1] + store->bank_size;
    for (uint32_t offset = ownership->marker; offset < end; offset += BENCH_STORE_PAGE) {
        if (!store->read(store->context, offset, page, BENCH_STORE_PAGE)) return BENCH_IO;
        for (size_t index = 0; index < BENCH_STORE_PAGE; ++index) if (page[index] != 0xff) return BENCH_DENIED;
    }
    memset(page, 0xff, BENCH_STORE_PAGE);
    memcpy(page, "BOWN", 4);
    probe_put32(page + 4, 1);
    memcpy(page + 8, ownership->serial, 16);
    probe_put32(page + 24, store->bank[0]);
    probe_put32(page + 28, store->bank_size);
    probe_put32(page + 32, store->module_quota);
    probe_put32(page + 36, store->config_quota);
    memcpy(page + 40, evidence, 32);
    probe_put32(page + 72, probe_crc32(page, 72));
    if (!store->program(store->context, ownership->marker, page, BENCH_STORE_PAGE) ||
        !store->read(store->context, ownership->marker, verify, BENCH_STORE_PAGE) || memcmp(page, verify, BENCH_STORE_PAGE)) return BENCH_IO;
    return BENCH_OK;
}