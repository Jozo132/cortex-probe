#include "macro/store.h"
#include <assert.h>
#include <string.h>

enum { SLOT_BYTES = 2 * MACRO_STORE_SECTOR };
static uint8_t flash[2 * SLOT_BYTES], baseline[sizeof flash], scratch[MACRO_STORE_PACKAGE];
static unsigned writes, fail_at;
static size_t written_before_failure;
static bool corrupt_payload;

static bool read_flash(void *context, uint32_t offset, void *data, size_t size) {
    (void)context;
    assert(offset <= sizeof flash && size <= sizeof flash - offset);
    memcpy(data, flash + offset, size);
    return true;
}

static bool erase_flash(void *context, uint32_t offset, size_t size) {
    (void)context;
    assert(offset % MACRO_STORE_SECTOR == 0 && size == SLOT_BYTES && offset <= sizeof flash - size);
    bool succeeds = ++writes != fail_at;
    memset(flash + offset, 0xff, succeeds ? size : written_before_failure);
    return succeeds;
}

static bool program_flash(void *context, uint32_t offset, const void *data, size_t size) {
    (void)context;
    assert(offset % MACRO_STORE_PAGE == 0 && size == MACRO_STORE_PAGE && offset <= sizeof flash - size);
    const uint8_t *bytes = data;
    bool succeeds = ++writes != fail_at;
    for (size_t index = 0; index < (succeeds ? size : written_before_failure); ++index) {
        assert((flash[offset + index] & bytes[index]) == bytes[index]);
        flash[offset + index] &= bytes[index];
    }
    if (corrupt_payload && offset == SLOT_BYTES + MACRO_STORE_PAGE) flash[offset] &= 0x7f;
    return succeeds;
}

int main(void) {
    const macro_store store = {NULL, read_flash, erase_flash, program_flash, {0, SLOT_BYTES}, SLOT_BYTES};
    static uint8_t first[1000], second[MACRO_STORE_PACKAGE];
    memset(flash, 0xff, sizeof flash);
    memset(first, 0x35, sizeof first);
    memset(second, 0xc1, sizeof second);
    size_t size;
    assert(macro_store_load(&store, scratch, &size) == MACRO_STORE_EMPTY && size == 0);
    assert(macro_store_replace(&store, first, sizeof first, scratch) == MACRO_STORE_OK);
    memcpy(baseline, flash, sizeof flash);
    unsigned publish = 2 + (sizeof second + MACRO_STORE_PAGE - 1) / MACRO_STORE_PAGE;
    for (fail_at = 1; fail_at <= publish; ++fail_at) {
        for (written_before_failure = 0; written_before_failure <= MACRO_STORE_PAGE; ++written_before_failure) {
            memcpy(flash, baseline, sizeof flash);
            writes = 0;
            assert(macro_store_replace(&store, second, sizeof second, scratch) == MACRO_STORE_IO);
            assert(macro_store_load(&store, scratch, &size) == MACRO_STORE_OK);
            if (size == sizeof second) {
                assert(fail_at == publish && !memcmp(scratch, second, size));
            } else {
                assert(size == sizeof first && !memcmp(scratch, first, size));
            }
        }
    }
    fail_at = 0;
    memcpy(flash, baseline, sizeof flash);
    corrupt_payload = true;
    assert(macro_store_replace(&store, second, sizeof second, scratch) == MACRO_STORE_IO);
    corrupt_payload = false;
    assert(macro_store_load(&store, scratch, &size) == MACRO_STORE_OK && size == sizeof first);
    assert(!memcmp(scratch, first, size));
    assert(macro_store_replace(&store, second, sizeof second, scratch) == MACRO_STORE_OK);
    assert(macro_store_load(&store, scratch, &size) == MACRO_STORE_OK && size == sizeof second);
    memcpy(baseline, flash, sizeof flash);
    for (written_before_failure = 0; written_before_failure <= MACRO_STORE_PAGE; ++written_before_failure) {
        memcpy(flash, baseline, sizeof flash);
        writes = 0;
        fail_at = 2;
        assert(macro_store_replace(&store, NULL, 0, scratch) == MACRO_STORE_IO);
        macro_store_result result = macro_store_load(&store, scratch, &size);
        assert((result == MACRO_STORE_EMPTY && size == 0) ||
               (result == MACRO_STORE_OK && size == sizeof second && !memcmp(scratch, second, size)));
    }
    fail_at = 0;
    assert(macro_store_replace(&store, NULL, 0, scratch) == MACRO_STORE_OK);
    assert(macro_store_load(&store, scratch, &size) == MACRO_STORE_EMPTY && size == 0);
    assert(macro_store_replace(&store, first, sizeof first, scratch) == MACRO_STORE_OK);
    assert(macro_store_load(&store, scratch, &size) == MACRO_STORE_OK && size == sizeof first);
}