#include "macro/store.h"
#include "hardware/flash.h"
#include "hardware/regs/addressmap.h"
#include "pico/flash.h"
#include "pico/unique_id.h"
#include <string.h>

enum {
    STORE_BEGIN = PROBE_LEGACY_STORE_BEGIN - PROBE_FLASH_BASE,
    STORE_END = PROBE_MODULE_END - PROBE_FLASH_BASE,
    SLOT_SIZE = (STORE_END - STORE_BEGIN) / 2
};
_Static_assert(PROBE_FLASH_BASE == XIP_BASE && PROBE_FLASH_ERASE_BYTES == FLASH_SECTOR_SIZE &&
               MACRO_STORE_SECTOR == FLASH_SECTOR_SIZE && MACRO_STORE_PAGE == FLASH_PAGE_SIZE &&
               STORE_BEGIN % FLASH_SECTOR_SIZE == 0 && SLOT_SIZE == 8192 &&
               STORE_END == STORE_BEGIN + 2 * SLOT_SIZE && STORE_END <= PICO_FLASH_SIZE_BYTES,
               "Invalid macro flash layout");

typedef struct {
    uint32_t offset;
    size_t size;
    const uint8_t *data;
} flash_operation;

static bool in_store(uint32_t offset, size_t size) {
    return offset >= STORE_BEGIN && offset < STORE_END && size <= STORE_END - offset;
}

static bool read_flash(void *context, uint32_t offset, void *data, size_t size) {
    (void)context;
    if (!in_store(offset, size)) return false;
    memcpy(data, (const void *)(uintptr_t)(XIP_BASE + offset), size);
    return true;
}

static void __not_in_flash_func(write_flash)(void *context) {
    const flash_operation *operation = context;
    if (operation->data) flash_range_program(operation->offset, operation->data, operation->size);
    else flash_range_erase(operation->offset, operation->size);
}

static bool erase_flash(void *context, uint32_t offset, size_t size) {
    (void)context;
    if (!in_store(offset, size) || size != SLOT_SIZE || (offset - STORE_BEGIN) % SLOT_SIZE) return false;
    flash_operation operation = {offset, size, NULL};
    return flash_safe_execute(write_flash, &operation, 100) == PICO_OK;
}

static bool program_flash(void *context, uint32_t offset, const void *data, size_t size) {
    (void)context;
    if (!in_store(offset, size) || size != FLASH_PAGE_SIZE || offset % FLASH_PAGE_SIZE) return false;
    flash_operation operation = {offset, size, data};
    return flash_safe_execute(write_flash, &operation, 100) == PICO_OK;
}

const macro_store *probe_macro_board_store(void) {
    static const macro_store store = {NULL, read_flash, erase_flash, program_flash,
                                      {STORE_BEGIN, STORE_BEGIN + SLOT_SIZE}, SLOT_SIZE};
    char serial[PICO_UNIQUE_BOARD_ID_SIZE_BYTES * 2 + 1];
    pico_get_unique_board_id_string(serial, sizeof serial);
    return strcmp(serial, PROBE_MACRO_STORE_SERIAL) == 0 ? &store : NULL;
}