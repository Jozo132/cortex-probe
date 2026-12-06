#include "bench/store.h"
#include "hardware/flash.h"
#include "hardware/regs/addressmap.h"
#include "pico/flash.h"
#include "pico/unique_id.h"

#include <string.h>

enum {
    OWNER = PROBE_APPLICATION_END - PROBE_FLASH_BASE,
    FIRST_BANK = PROBE_BENCH_BANKS_BEGIN - PROBE_FLASH_BASE,
    LEGACY_BEGIN = PROBE_LEGACY_STORE_BEGIN - PROBE_FLASH_BASE,
    BANK_SIZE = (LEGACY_BEGIN - FIRST_BANK) / 2
};
_Static_assert(PROBE_FLASH_BASE == XIP_BASE && PROBE_FLASH_ERASE_BYTES == FLASH_SECTOR_SIZE &&
               BENCH_STORE_SECTOR == FLASH_SECTOR_SIZE && BENCH_STORE_PAGE == FLASH_PAGE_SIZE &&
               OWNER + FLASH_SECTOR_SIZE == FIRST_BANK && BANK_SIZE == 576 * 1024 &&
               FIRST_BANK + 2 * BANK_SIZE == LEGACY_BEGIN && LEGACY_BEGIN <= PICO_FLASH_SIZE_BYTES,
               "Invalid bench flash layout");

typedef struct { uint32_t offset; size_t size; const uint8_t *data; } flash_operation;
static uint8_t marker_page[BENCH_STORE_PAGE], verify_page[BENCH_STORE_PAGE];

static bool read_flash(void *context, uint32_t offset, void *data, size_t size) {
    (void)context;
    if (offset < OWNER || offset >= LEGACY_BEGIN || size > LEGACY_BEGIN - offset) return false;
    memcpy(data, (const void *)(uintptr_t)(XIP_BASE + offset), size);
    return true;
}

static void __not_in_flash_func(write_flash)(void *context) {
    const flash_operation *operation = context;
    if (operation->data) flash_range_program(operation->offset, operation->data, operation->size);
    else flash_range_erase(operation->offset, operation->size);
}

static bool erase_flash(void *context, uint32_t offset, size_t size);
static bool program_flash(void *context, uint32_t offset, const void *data, size_t size);
static const bench_store store = {NULL, read_flash, erase_flash, program_flash,
                                  {FIRST_BANK, FIRST_BANK + BANK_SIZE}, BANK_SIZE, 512 * 1024, 32 * 1024, true};
static const bench_ownership ownership = {&store, OWNER, PROBE_BENCH_STORE_SERIAL};

static bool serial_matches(void) {
    char serial[PICO_UNIQUE_BOARD_ID_SIZE_BYTES * 2 + 1];
    pico_get_unique_board_id_string(serial, sizeof serial);
    return strcmp(serial, PROBE_BENCH_STORE_SERIAL) == 0;
}

static bool erase_flash(void *context, uint32_t offset, size_t size) {
    (void)context;
    if (size != BANK_SIZE || (offset != store.bank[0] && offset != store.bank[1]) ||
        !serial_matches() || bench_owned(&ownership, marker_page) != BENCH_OK) return false;
    flash_operation operation = {offset, size, NULL};
    return flash_safe_execute(write_flash, &operation, 1000) == PICO_OK;
}

static bool program_flash(void *context, uint32_t offset, const void *data, size_t size) {
    (void)context;
    if (size != FLASH_PAGE_SIZE || offset % FLASH_PAGE_SIZE || !serial_matches()) return false;
    if (offset != OWNER && (offset < FIRST_BANK || offset >= LEGACY_BEGIN ||
                            bench_owned(&ownership, marker_page) != BENCH_OK)) return false;
    flash_operation operation = {offset, size, data};
    return flash_safe_execute(write_flash, &operation, 1000) == PICO_OK;
}

const bench_store *probe_bench_board_store(void) {
    return serial_matches() && bench_owned(&ownership, marker_page) == BENCH_OK ? &store : NULL;
}

bench_result probe_bench_board_provision(const uint8_t evidence[32]) {
    if (!serial_matches()) return BENCH_DENIED;
    return bench_provision(&ownership, evidence, marker_page, verify_page);
}