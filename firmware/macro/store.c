#include "macro/store.h"
#include "protocol/wire.h"
#include <string.h>

typedef struct {
    uint32_t generation, size;
} stored_record;

static bool valid_layout(const macro_store *store) {
    if (!store || !store->read || !store->erase || !store->program ||
        store->slot_size < MACRO_STORE_PAGE + MACRO_STORE_PACKAGE || store->slot_size % MACRO_STORE_SECTOR) return false;
    for (size_t index = 0; index < 2; ++index)
        if (store->slot[index] % MACRO_STORE_SECTOR || store->slot[index] > UINT32_MAX - store->slot_size) return false;
    uint32_t low = store->slot[0] < store->slot[1] ? store->slot[0] : store->slot[1];
    uint32_t high = store->slot[0] < store->slot[1] ? store->slot[1] : store->slot[0];
    return high - low >= store->slot_size;
}

static bool read_record(const macro_store *store, size_t index, uint8_t *scratch, stored_record *record) {
    uint8_t header[20];
    uint32_t address = store->slot[index];
    *record = (stored_record){0};
    if (!store->read(store->context, address, header, sizeof header)) return false;
    if (memcmp(header, "MS01", 4) || probe_get32(header + 16) != probe_crc32(header, 16)) return true;
    uint32_t size = probe_get32(header + 8), generation = probe_get32(header + 4);
    if (size > MACRO_STORE_PACKAGE || !generation) return true;
    if (size && !store->read(store->context, address + MACRO_STORE_PAGE, scratch, size)) return false;
    if (probe_get32(header + 12) == probe_crc32(scratch, size)) *record = (stored_record){generation, size};
    return true;
}

static bool select_record(const macro_store *store, uint8_t *scratch, stored_record record[2], size_t *current) {
    if (!read_record(store, 0, scratch, &record[0]) || !read_record(store, 1, scratch, &record[1])) return false;
    uint32_t difference = record[1].generation - record[0].generation;
    *current = record[1].generation && (!record[0].generation || (difference && difference < UINT32_C(0x80000000)));
    return true;
}

macro_store_result macro_store_load(const macro_store *store, uint8_t scratch[MACRO_STORE_PACKAGE], size_t *size) {
    if (!valid_layout(store) || !scratch || !size) return MACRO_STORE_INVALID;
    stored_record records[2];
    size_t current;
    if (!select_record(store, scratch, records, &current)) return MACRO_STORE_IO;
    *size = records[current].size;
    if (!*size) return MACRO_STORE_EMPTY;
    stored_record verified;
    if (!read_record(store, current, scratch, &verified) || verified.size != *size ||
        verified.generation != records[current].generation) return MACRO_STORE_IO;
    return MACRO_STORE_OK;
}

macro_store_result macro_store_replace(const macro_store *store, const uint8_t *package, size_t size,
                                       uint8_t scratch[MACRO_STORE_PACKAGE]) {
    if (!valid_layout(store) || !scratch || size > MACRO_STORE_PACKAGE || (size && !package)) return MACRO_STORE_INVALID;
    stored_record records[2];
    size_t current;
    if (!select_record(store, scratch, records, &current)) return MACRO_STORE_IO;
    size_t next = records[current].generation ? 1 - current : 0;
    uint32_t address = store->slot[next], generation = records[current].generation + 1;
    if (!generation) generation = 1;
    uint8_t page[MACRO_STORE_PAGE];
    if (!store->erase(store->context, address, store->slot_size)) return MACRO_STORE_IO;
    for (size_t offset = 0; offset < size; offset += sizeof page) {
        size_t remaining = size - offset;
        memset(page, 0xff, sizeof page);
        memcpy(page, package + offset, remaining < sizeof page ? remaining : sizeof page);
        if (!store->program(store->context, address + MACRO_STORE_PAGE + (uint32_t)offset, page, sizeof page))
            return MACRO_STORE_IO;
    }
    if (size && (!store->read(store->context, address + MACRO_STORE_PAGE, scratch, size) || memcmp(package, scratch, size)))
        return MACRO_STORE_IO;
    memset(page, 0xff, sizeof page);
    memcpy(page, "MS01", 4);
    probe_put32(page + 4, generation);
    probe_put32(page + 8, (uint32_t)size);
    probe_put32(page + 12, probe_crc32(package, size));
    probe_put32(page + 16, probe_crc32(page, 16));
    if (!store->program(store->context, address, page, sizeof page)) return MACRO_STORE_IO;
    stored_record verified;
    if (!read_record(store, next, scratch, &verified) || verified.generation != generation || verified.size != size)
        return MACRO_STORE_IO;
    return MACRO_STORE_OK;
}