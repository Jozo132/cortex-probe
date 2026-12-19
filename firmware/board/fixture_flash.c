#include "fixture_flash.h"

#include "hardware/flash.h"
#include "hardware/regs/addressmap.h"
#include "pico/flash.h"
#include "protocol/dispatch.h"

#include <string.h>

enum {
    POLICY_OFFSET = PROBE_POLICY_BEGIN - PROBE_FLASH_BASE,
    HEADER_BYTES = 12,
    RECORD_BYTES = ((HEADER_BYTES + PROBE_FIXTURE_MAX_BYTES + 4 + FLASH_PAGE_SIZE - 1) /
                    FLASH_PAGE_SIZE) * FLASH_PAGE_SIZE
};
static const uint8_t magic[] = {'C', 'P', 'F', '1'};
_Static_assert(PROBE_FLASH_BASE == XIP_BASE && PROBE_FLASH_ERASE_BYTES == FLASH_SECTOR_SIZE &&
               POLICY_OFFSET % FLASH_SECTOR_SIZE == 0 && RECORD_BYTES <= FLASH_SECTOR_SIZE,
               "Invalid fixture policy storage bounds");

static const uint8_t *const slots[2] = {
    (const uint8_t *)(XIP_BASE + POLICY_OFFSET),
    (const uint8_t *)(XIP_BASE + POLICY_OFFSET + FLASH_SECTOR_SIZE)
};

static bool slot_owned(const uint8_t *slot) {
    return !memcmp(slot, magic, sizeof magic);
}

static bool slot_blank(const uint8_t *slot) {
    for (size_t i = 0; i < FLASH_SECTOR_SIZE; ++i) if (slot[i] != 0xff) return false;
    return true;
}

static uint32_t generation(const uint8_t *slot) {
    if (!slot_owned(slot)) return 0;
    uint32_t size = probe_get32(slot + 8);
    if (size < PROBE_FIXTURE_V1_HEADER_BYTES || size > PROBE_FIXTURE_MAX_BYTES ||
        probe_crc32(slot, HEADER_BYTES + size) != probe_get32(slot + HEADER_BYTES + size)) return 0;
    return probe_get32(slot + 4);
}

static int current_slot(void) {
    uint32_t first = generation(slots[0]), second = generation(slots[1]);
    return first || second ? (second > first ? 1 : 0) : -1;
}

bool probe_fixture_flash_load(uint8_t *data, size_t *size) {
    *size = 0;
    int current = current_slot();
    if (current < 0) return slot_blank(slots[0]) && slot_blank(slots[1]);
    const uint8_t *slot = slots[current];
    *size = probe_get32(slot + 8);
    memcpy(data, slot + HEADER_BYTES, *size);
    return true;
}

typedef struct {
    uint32_t offset;
    bool erase;
    uint8_t data[RECORD_BYTES];
} flash_update;

static void __not_in_flash_func(write_slot)(void *context) {
    const flash_update *update = context;
    if (update->erase) flash_range_erase(update->offset, FLASH_SECTOR_SIZE);
    flash_range_program(update->offset, update->data, RECORD_BYTES);
}

bool probe_fixture_flash_save(const uint8_t *data, size_t size) {
    if (size < PROBE_FIXTURE_V1_HEADER_BYTES || size > PROBE_FIXTURE_MAX_BYTES) return false;
    int current = current_slot();
    uint32_t next_generation = current < 0 ? 1 : generation(slots[current]) + 1;
    if (!next_generation) return false;
    unsigned next = current == 0 ? 1 : 0;
    if (current < 0 && !slot_owned(slots[0]) && !slot_blank(slots[0])) next = 1;
    bool blank = slot_blank(slots[next]);
    if (!blank && !slot_owned(slots[next])) return false;

    static flash_update update;
    update.offset = POLICY_OFFSET + next * FLASH_SECTOR_SIZE;
    update.erase = !blank;
    memset(update.data, 0xff, sizeof update.data);
    memcpy(update.data, magic, sizeof magic);
    probe_put32(update.data + 4, next_generation);
    probe_put32(update.data + 8, (uint32_t)size);
    memcpy(update.data + HEADER_BYTES, data, size);
    probe_put32(update.data + HEADER_BYTES + size, probe_crc32(update.data, HEADER_BYTES + size));
    flash_safe_execute(write_slot, &update, 1000);
    return !memcmp(slots[next], update.data, RECORD_BYTES);
}
