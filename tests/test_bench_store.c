#include "bench/store.h"

#include <assert.h>
#include <stdio.h>
#include <string.h>

enum { BANK_BYTES = 4 * BENCH_STORE_SECTOR };
static uint8_t flash[2 * BANK_BYTES], baseline[sizeof flash], output[1200];
static bench_workspace workspace;
static unsigned writes, fail_at;
static size_t partial;
enum { LARGE_BANK = 576 * 1024 };
static uint8_t large_flash[2 * LARGE_BANK], large_module[8746], large_config[8192];
static uint8_t provision_flash[BENCH_STORE_SECTOR + 2 * BANK_BYTES];
static unsigned provision_writes, provision_failure;
static bool provision_interrupt;

static bool provision_read(void *context, uint32_t offset, void *data, size_t size) {
    (void)context;
    assert(offset <= sizeof provision_flash && size <= sizeof provision_flash - offset);
    memcpy(data, provision_flash + offset, size);
    return true;
}

static bool provision_program(void *context, uint32_t offset, const void *data, size_t size) {
    (void)context;
    assert(offset == 0 && size == BENCH_STORE_PAGE);
    ++provision_writes;
    memcpy(provision_flash, data, provision_interrupt ? provision_failure : size);
    return !provision_interrupt;
}

static bool large_read(void *context, uint32_t offset, void *data, size_t size) {
    (void)context;
    assert(offset <= sizeof large_flash && size <= sizeof large_flash - offset);
    memcpy(data, large_flash + offset, size);
    return true;
}

static bool large_erase(void *context, uint32_t offset, size_t size) {
    (void)context;
    assert(offset % LARGE_BANK == 0 && size == LARGE_BANK && offset <= sizeof large_flash - size);
    memset(large_flash + offset, 0xff, size);
    return true;
}

static bool large_program(void *context, uint32_t offset, const void *data, size_t size) {
    (void)context;
    assert(offset % BENCH_STORE_PAGE == 0 && size == BENCH_STORE_PAGE && offset <= sizeof large_flash - size);
    const uint8_t *input = data;
    for (size_t index = 0; index < size; ++index) {
        assert((large_flash[offset + index] & input[index]) == input[index]);
        large_flash[offset + index] &= input[index];
    }
    return true;
}

static bool read_flash(void *context, uint32_t offset, void *data, size_t size) {
    (void)context;
    assert(offset <= sizeof flash && size <= sizeof flash - offset);
    memcpy(data, flash + offset, size);
    return true;
}

static bool erase_flash(void *context, uint32_t offset, size_t size) {
    (void)context;
    assert(offset % BANK_BYTES == 0 && size == BANK_BYTES && offset <= sizeof flash - size);
    bool success = ++writes != fail_at;
    memset(flash + offset, 0xff, success ? size : partial);
    return success;
}

static bool program_flash(void *context, uint32_t offset, const void *data, size_t size) {
    (void)context;
    assert(offset % BENCH_STORE_PAGE == 0 && size == BENCH_STORE_PAGE && offset <= sizeof flash - size);
    bool success = ++writes != fail_at;
    const uint8_t *bytes = data;
    for (size_t index = 0; index < (success ? size : partial); ++index) {
        assert((flash[offset + index] & bytes[index]) == bytes[index]);
        flash[offset + index] &= bytes[index];
    }
    return success;
}

int main(void) {
    bench_store store = {NULL, read_flash, erase_flash, program_flash, {0, BANK_BYTES}, BANK_BYTES, 4096, 2048, true};
    uint8_t first[1000], second[1100], config[32];
    memset(first, 0x35, sizeof first);
    memset(second, 0xc1, sizeof second);
    memset(config, 0x42, sizeof config);
    memset(flash, 0xff, sizeof flash);
    assert(bench_store_scan(&store, &workspace) == BENCH_EMPTY);
    assert(bench_store_replace(&store, &workspace, BENCH_STORE_MODULE, "first", first, sizeof first) == BENCH_OK);
    assert(bench_store_replace(&store, &workspace, BENCH_STORE_CONFIG, "fixture", config, sizeof config) == BENCH_OK);
    assert(bench_store_scan(&store, &workspace) == BENCH_OK && workspace.count == 2);
    assert(bench_store_read(&store, &workspace, BENCH_STORE_MODULE, "first", 0, output, sizeof first) == BENCH_OK);
    assert(!memcmp(output, first, sizeof first));
    memcpy(baseline, flash, sizeof flash);
    writes = 0;
    assert(bench_store_replace(&store, &workspace, BENCH_STORE_MODULE, "second", second, sizeof second) == BENCH_OK);
    unsigned operations = writes;
    for (fail_at = 1; fail_at <= operations; ++fail_at) {
        for (partial = 0; partial <= BENCH_STORE_PAGE; ++partial) {
            memcpy(flash, baseline, sizeof flash);
            writes = 0;
            assert(bench_store_replace(&store, &workspace, BENCH_STORE_MODULE, "second", second, sizeof second) == BENCH_IO);
            assert(bench_store_read(&store, &workspace, BENCH_STORE_MODULE, "first", 0, output, sizeof first) == BENCH_OK);
            assert(!memcmp(output, first, sizeof first));
            assert(bench_store_read(&store, &workspace, BENCH_STORE_CONFIG, "fixture", 0, output, sizeof config) == BENCH_OK);
            assert(!memcmp(output, config, sizeof config));
            bench_result found = bench_store_read(&store, &workspace, BENCH_STORE_MODULE, "second", 0, output, sizeof second);
            assert(found == BENCH_NOT_FOUND || (found == BENCH_OK && !memcmp(output, second, sizeof second)));
        }
    }
    static const size_t erase_interrupts[] = {4095, 4096, 8191, 8192, 12287, 12288, BANK_BYTES - 1, BANK_BYTES};
    for (size_t index = 0; index < sizeof erase_interrupts / sizeof erase_interrupts[0]; ++index) {
        memcpy(flash, baseline, sizeof flash);
        writes = 0;
        fail_at = 1;
        partial = erase_interrupts[index];
        assert(bench_store_replace(&store, &workspace, BENCH_STORE_MODULE, "second", second, sizeof second) == BENCH_IO);
        assert(bench_store_read(&store, &workspace, BENCH_STORE_MODULE, "first", 0, output, sizeof first) == BENCH_OK);
        assert(!memcmp(output, first, sizeof first));
    }
    fail_at = 0;
    assert(bench_store_replace(&store, &workspace, BENCH_STORE_MODULE, "second", second, sizeof second) == BENCH_OK);
    assert(bench_store_replace(&store, &workspace, BENCH_STORE_MODULE, "first", NULL, 0) == BENCH_OK);
    assert(bench_store_read(&store, &workspace, BENCH_STORE_MODULE, "first", 0, output, 1) == BENCH_NOT_FOUND);
    assert(bench_store_read(&store, &workspace, BENCH_STORE_MODULE, "second", 0, output, sizeof second) == BENCH_OK);
    assert(!memcmp(output, second, sizeof second));
    assert(bench_store_read(&store, &workspace, BENCH_STORE_MODULE, "second", 1000, output, 101) == BENCH_INVALID);
    assert(bench_store_replace(&store, &workspace, BENCH_STORE_CONFIG, "bad name", config, sizeof config) == BENCH_INVALID);
    store.config_quota = 16;
    writes = 0;
    assert(bench_store_replace(&store, &workspace, BENCH_STORE_CONFIG, "other", config, sizeof config) == BENCH_FULL);
    assert(!writes);
    store.config_quota = 2048;
    assert(bench_store_scan(&store, &workspace) == BENCH_OK);
    unsigned newest = workspace.current;
    flash[store.bank[newest] + BENCH_STORE_SECTOR] ^= 1;
    assert(bench_store_scan(&store, &workspace) == BENCH_OK && workspace.current != newest);
    store.writable = false;
    assert(bench_store_replace(&store, &workspace, BENCH_STORE_CONFIG, "fixture", NULL, 0) == BENCH_DENIED);

    bench_store large = {NULL, large_read, large_erase, large_program, {0, LARGE_BANK}, LARGE_BANK, 512 * 1024, 32 * 1024, true};
    memset(large_flash, 0xff, sizeof large_flash);
    memset(large_module, 0x5a, sizeof large_module);
    memset(large_config, 0xa5, sizeof large_config);
    char name[16];
    for (unsigned index = 0; index < 60; ++index) {
        snprintf(name, sizeof name, "module%u", index);
        assert(bench_store_replace(&large, &workspace, BENCH_STORE_MODULE, name, large_module, index == 59 ? 8746 : 8738) == BENCH_OK);
    }
    for (unsigned index = 0; index < 4; ++index) {
        snprintf(name, sizeof name, "config%u", index);
        assert(bench_store_replace(&large, &workspace, BENCH_STORE_CONFIG, name, large_config, sizeof large_config) == BENCH_OK);
    }
    assert(bench_store_scan(&large, &workspace) == BENCH_OK && workspace.count == 64);
    assert(bench_store_replace(&large, &workspace, BENCH_STORE_MODULE, "overflow", large_module, 1) == BENCH_FULL);
    assert(bench_store_read(&large, &workspace, BENCH_STORE_CONFIG, "config3", 7000, output, 1000) == BENCH_OK);
    assert(!memcmp(output, large_config + 7000, 1000));

    bench_store unowned = {NULL, provision_read, erase_flash, provision_program,
                           {BENCH_STORE_SECTOR, BENCH_STORE_SECTOR + BANK_BYTES}, BANK_BYTES, 4096, 2048, true};
    bench_ownership ownership = {.store = &unowned};
    memcpy(ownership.serial, "0123456789ABCDEF", sizeof ownership.serial);
    uint8_t evidence[32], page[BENCH_STORE_PAGE], verify[BENCH_STORE_PAGE];
    memset(evidence, 0x37, sizeof evidence);
    for (size_t offset = 0; offset < sizeof provision_flash; offset += BENCH_STORE_PAGE) {
        memset(provision_flash, 0xff, sizeof provision_flash);
        provision_flash[offset] = 0x12;
        provision_writes = 0;
        assert(bench_provision(&ownership, evidence, page, verify) == BENCH_DENIED && !provision_writes);
    }
    for (unsigned interrupted = 0; interrupted < BENCH_STORE_PAGE; ++interrupted) {
        memset(provision_flash, 0xff, sizeof provision_flash);
        provision_failure = interrupted;
        provision_interrupt = true;
        assert(bench_provision(&ownership, evidence, page, verify) == BENCH_IO);
        assert(bench_owned(&ownership, page) == (interrupted >= 76 ? BENCH_OK : BENCH_DENIED));
        provision_interrupt = false;
        if (interrupted) assert(bench_provision(&ownership, evidence, page, verify) == BENCH_DENIED);
    }
    provision_failure = 0;
    memset(provision_flash, 0xff, sizeof provision_flash);
    assert(bench_provision(&ownership, evidence, page, verify) == BENCH_OK);
    assert(bench_owned(&ownership, page) == BENCH_OK);
    ownership.serial[0] ^= 1;
    assert(bench_owned(&ownership, page) == BENCH_DENIED);
}