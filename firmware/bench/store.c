#include "bench/store.h"
#include "protocol/wire.h"

#include <string.h>

enum { DIRECTORY_OFFSET = BENCH_STORE_PAGE, RECORD_BYTES = 32, DATA_OFFSET = BENCH_STORE_SECTOR };

static bool layout_valid(const bench_store *store) {
    if (!store || !store->read || !store->erase || !store->program || store->bank_size < 2 * BENCH_STORE_SECTOR ||
        store->bank_size % BENCH_STORE_SECTOR) return false;
    for (unsigned index = 0; index < 2; ++index)
        if (store->bank[index] % BENCH_STORE_SECTOR || store->bank[index] > UINT32_MAX - store->bank_size) return false;
    uint32_t low = store->bank[0] < store->bank[1] ? store->bank[0] : store->bank[1];
    uint32_t high = store->bank[0] < store->bank[1] ? store->bank[1] : store->bank[0];
    return high - low >= store->bank_size;
}

static bool valid_name(const char *name) {
    if (!name) return false;
    size_t index = 0;
    while (index < 16 && name[index]) {
        unsigned char value = (unsigned char)name[index++];
        if (!((value >= 'a' && value <= 'z') || (value >= 'A' && value <= 'Z') ||
              (value >= '0' && value <= '9') || value == '_' || value == '-')) return false;
    }
    return index && index < 16;
}

static void encode_record(uint8_t *data, const bench_record *record) {
    memcpy(data, record->name, 16);
    probe_put32(data + 16, record->kind);
    probe_put32(data + 20, record->offset);
    probe_put32(data + 24, record->size);
    probe_put32(data + 28, record->crc);
}

static bool decode_record(bench_record *record, const uint8_t *data) {
    memcpy(record->name, data, 16);
    if (!valid_name(record->name)) return false;
    size_t end = strlen(record->name) + 1;
    while (end < 16) if (record->name[end++]) return false;
    record->kind = probe_get32(data + 16);
    record->offset = probe_get32(data + 20);
    record->size = probe_get32(data + 24);
    record->crc = probe_get32(data + 28);
    return (record->kind == BENCH_STORE_MODULE || record->kind == BENCH_STORE_CONFIG) && record->size;
}

static bench_result scan_bank(const bench_store *store, bench_workspace *workspace, unsigned bank, bool *valid) {
    *valid = false;
    uint32_t base = store->bank[bank];
    if (!store->read(store->context, base, workspace->page, BENCH_STORE_PAGE)) return BENCH_IO;
    if (memcmp(workspace->page, "BS01", 4) || probe_get32(workspace->page + 24) != probe_crc32(workspace->page, 24)) return BENCH_OK;
    uint32_t generation = probe_get32(workspace->page + 4), count = probe_get32(workspace->page + 8);
    uint32_t expected_crc = probe_get32(workspace->page + 12), expected_modules = probe_get32(workspace->page + 16);
    uint32_t expected_config = probe_get32(workspace->page + 20);
    if (!generation || count > BENCH_STORE_RECORDS) return BENCH_OK;
    uint32_t directory_crc = 0, modules = 0, config = 0, next = DATA_OFFSET;
    for (uint32_t index = 0; index < count; ++index) {
        if (!store->read(store->context, base + DIRECTORY_OFFSET + index * RECORD_BYTES, workspace->page, RECORD_BYTES)) return BENCH_IO;
        directory_crc = probe_crc32_extend(directory_crc, workspace->page, RECORD_BYTES);
        bench_record *record = &workspace->records[index];
        if (!decode_record(record, workspace->page) || record->offset != next || record->size > store->bank_size - next) return BENCH_OK;
        for (uint32_t previous = 0; previous < index; ++previous)
            if (workspace->records[previous].kind == record->kind && !strcmp(workspace->records[previous].name, record->name)) return BENCH_OK;
        uint32_t *total = record->kind == BENCH_STORE_MODULE ? &modules : &config;
        uint32_t quota = record->kind == BENCH_STORE_MODULE ? store->module_quota : store->config_quota;
        if (*total > quota || record->size > quota - *total) return BENCH_OK;
        *total += record->size;
        uint32_t crc = 0;
        for (uint32_t offset = 0; offset < record->size;) {
            size_t length = record->size - offset;
            if (length > BENCH_STORE_PAGE) length = BENCH_STORE_PAGE;
            if (!store->read(store->context, base + record->offset + offset, workspace->page, length)) return BENCH_IO;
            crc = probe_crc32_extend(crc, workspace->page, length);
            offset += (uint32_t)length;
        }
        if (crc != record->crc || record->size > UINT32_MAX - (BENCH_STORE_PAGE - 1)) return BENCH_OK;
        uint32_t padded = (record->size + BENCH_STORE_PAGE - 1) & ~(uint32_t)(BENCH_STORE_PAGE - 1);
        if (padded > store->bank_size - next) return BENCH_OK;
        next += padded;
    }
    if (directory_crc != expected_crc || modules != expected_modules || config != expected_config) return BENCH_OK;
    workspace->generation = generation;
    workspace->count = count;
    workspace->current = bank;
    *valid = true;
    return BENCH_OK;
}

bench_result bench_store_scan(const bench_store *store, bench_workspace *workspace) {
    if (!layout_valid(store) || !workspace) return BENCH_INVALID;
    bool valid, found = false;
    uint32_t newest = 0;
    unsigned selected = 0;
    for (unsigned bank = 0; bank < 2; ++bank) {
        bench_result result = scan_bank(store, workspace, bank, &valid);
        if (result != BENCH_OK) return result;
        if (valid) {
            uint32_t difference = workspace->generation - newest;
            if (!found || (difference && difference < UINT32_C(0x80000000))) {
                newest = workspace->generation;
                selected = bank;
                found = true;
            }
        }
    }
    if (!found) {
        workspace->count = workspace->generation = 0;
        workspace->current = 1;
        return BENCH_EMPTY;
    }
    bench_result result = scan_bank(store, workspace, selected, &valid);
    return result != BENCH_OK ? result : valid ? BENCH_OK : BENCH_IO;
}

bench_result bench_store_read(const bench_store *store, bench_workspace *workspace, uint32_t kind,
                              const char *name, uint32_t offset, void *data, size_t size) {
    if (!valid_name(name) || (size && !data)) return BENCH_INVALID;
    bench_result result = bench_store_scan(store, workspace);
    if (result == BENCH_EMPTY) return BENCH_NOT_FOUND;
    if (result != BENCH_OK) return result;
    for (uint32_t index = 0; index < workspace->count; ++index) {
        const bench_record *record = &workspace->records[index];
        if (record->kind != kind || strcmp(record->name, name)) continue;
        if (offset > record->size || size > record->size - offset) return BENCH_INVALID;
        return store->read(store->context, store->bank[workspace->current] + record->offset + offset, data, size) ? BENCH_OK : BENCH_IO;
    }
    return BENCH_NOT_FOUND;
}

static bool write_page(const bench_store *store, bench_workspace *workspace, uint32_t address) {
    return store->program(store->context, address, workspace->page, BENCH_STORE_PAGE) &&
           store->read(store->context, address, workspace->verify, BENCH_STORE_PAGE) &&
           !memcmp(workspace->page, workspace->verify, BENCH_STORE_PAGE);
}

bench_result bench_store_replace(const bench_store *store, bench_workspace *workspace, uint32_t kind,
                                 const char *name, const uint8_t *data, size_t size) {
    if (!layout_valid(store) || !workspace || !valid_name(name) ||
        (kind != BENCH_STORE_MODULE && kind != BENCH_STORE_CONFIG) || (size && !data) || size > UINT32_MAX) return BENCH_INVALID;
    if (!store->writable) return BENCH_DENIED;
    bench_result result = bench_store_scan(store, workspace);
    if (result != BENCH_OK && result != BENCH_EMPTY) return result;
    uint32_t index = 0;
    while (index < workspace->count && (workspace->records[index].kind != kind || strcmp(workspace->records[index].name, name))) ++index;
    if (!size && index == workspace->count) return BENCH_NOT_FOUND;
    if (size && index == workspace->count) {
        if (workspace->count == BENCH_STORE_RECORDS) return BENCH_FULL;
        memset(&workspace->records[index], 0, sizeof workspace->records[index]);
        memcpy(workspace->records[index].name, name, strlen(name));
        workspace->records[index].kind = kind;
        ++workspace->count;
    }
    if (!size) {
        memmove(&workspace->records[index], &workspace->records[index + 1],
                (workspace->count - index - 1) * sizeof workspace->records[0]);
        --workspace->count;
    } else {
        workspace->records[index].size = (uint32_t)size;
        workspace->records[index].crc = probe_crc32(data, size);
    }
    uint32_t modules = 0, config = 0, used = DATA_OFFSET;
    for (uint32_t position = 0; position < workspace->count; ++position) {
        const bench_record *record = &workspace->records[position];
        uint32_t *total = record->kind == BENCH_STORE_MODULE ? &modules : &config;
        uint32_t quota = record->kind == BENCH_STORE_MODULE ? store->module_quota : store->config_quota;
        if (*total > quota || record->size > quota - *total || record->size > UINT32_MAX - (BENCH_STORE_PAGE - 1)) return BENCH_FULL;
        *total += record->size;
        uint32_t padded = (record->size + BENCH_STORE_PAGE - 1) & ~(uint32_t)(BENCH_STORE_PAGE - 1);
        if (used > store->bank_size || padded > store->bank_size - used) return BENCH_FULL;
        used += padded;
    }
    unsigned target = 1u - workspace->current;
    uint32_t base = store->bank[target], old_base = store->bank[workspace->current], next = DATA_OFFSET;
    if (!store->erase(store->context, base, store->bank_size)) return BENCH_IO;
    for (uint32_t position = 0; position < workspace->count; ++position) {
        bench_record *record = &workspace->records[position];
        uint32_t source = record->offset;
        bool replacement = size && position == index;
        record->offset = next;
        for (uint32_t offset = 0; offset < record->size; offset += BENCH_STORE_PAGE) {
            size_t length = record->size - offset;
            if (length > BENCH_STORE_PAGE) length = BENCH_STORE_PAGE;
            memset(workspace->page, 0xff, BENCH_STORE_PAGE);
            if (replacement) memcpy(workspace->page, data + offset, length);
            else if (!store->read(store->context, old_base + source + offset, workspace->page, length)) return BENCH_IO;
            if (!write_page(store, workspace, base + next + offset)) return BENCH_IO;
        }
        next += (record->size + BENCH_STORE_PAGE - 1) & ~(uint32_t)(BENCH_STORE_PAGE - 1);
    }
    uint32_t directory_crc = 0;
    for (uint32_t first = 0; first < workspace->count; first += BENCH_STORE_PAGE / RECORD_BYTES) {
        memset(workspace->page, 0xff, BENCH_STORE_PAGE);
        for (uint32_t entry = 0; entry < BENCH_STORE_PAGE / RECORD_BYTES && first + entry < workspace->count; ++entry) {
            uint8_t *encoded = workspace->page + entry * RECORD_BYTES;
            encode_record(encoded, &workspace->records[first + entry]);
            directory_crc = probe_crc32_extend(directory_crc, encoded, RECORD_BYTES);
        }
        if (!write_page(store, workspace, base + DIRECTORY_OFFSET + first * RECORD_BYTES)) return BENCH_IO;
    }
    memset(workspace->page, 0xff, BENCH_STORE_PAGE);
    memcpy(workspace->page, "BS01", 4);
    uint32_t generation = workspace->generation + 1;
    if (!generation) generation = 1;
    probe_put32(workspace->page + 4, generation);
    probe_put32(workspace->page + 8, workspace->count);
    probe_put32(workspace->page + 12, directory_crc);
    probe_put32(workspace->page + 16, modules);
    probe_put32(workspace->page + 20, config);
    probe_put32(workspace->page + 24, probe_crc32(workspace->page, 24));
    if (!write_page(store, workspace, base)) return BENCH_IO;
    bool valid;
    result = scan_bank(store, workspace, target, &valid);
    return result != BENCH_OK ? result : valid && workspace->generation == generation ? BENCH_OK : BENCH_IO;
}