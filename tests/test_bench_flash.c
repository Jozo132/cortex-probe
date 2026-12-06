#define _GNU_SOURCE
#include "bench/store.h"
#include "hardware/flash.h"
#include "hardware/regs/addressmap.h"

#include <assert.h>
#include <string.h>
#include <sys/mman.h>

enum { FLASH_BYTES = 2 * 1024 * 1024, OWNER = 0xdb000, LEGACY = 0x1fc000 };
static uint8_t *flash;
static char serial[] = "0123456789ABCDEF";
static unsigned programs, erases;
static bool fail_execution;
static bench_workspace workspace;

void pico_get_unique_board_id_string(char *buffer, size_t size) {
    assert(size == sizeof serial);
    memcpy(buffer, serial, size);
}

int flash_safe_execute(void (*callback)(void *), void *context, uint32_t timeout) {
    assert(timeout == 1000);
    if (fail_execution) return -1;
    callback(context);
    return 0;
}

void flash_range_erase(uint32_t offset, size_t size) {
    assert(offset >= OWNER + FLASH_SECTOR_SIZE && offset <= LEGACY - size);
    ++erases;
    memset(flash + offset, 0xff, size);
}

void flash_range_program(uint32_t offset, const uint8_t *data, size_t size) {
    assert(offset >= OWNER && offset <= LEGACY - size && size == FLASH_PAGE_SIZE);
    ++programs;
    for (size_t index = 0; index < size; ++index) {
        assert((flash[offset + index] & data[index]) == data[index]);
        flash[offset + index] &= data[index];
    }
}

int main(void) {
    flash = mmap((void *)XIP_BASE, FLASH_BYTES, PROT_READ | PROT_WRITE,
                 MAP_PRIVATE | MAP_ANONYMOUS | MAP_FIXED_NOREPLACE, -1, 0);
    assert(flash == (void *)XIP_BASE);
    memset(flash, 0xff, FLASH_BYTES);
    memset(flash + LEGACY, 0xa5, FLASH_BYTES - LEGACY);
    uint8_t evidence[32], payload[700], result[700];
    memset(evidence, 0x37, sizeof evidence);
    memset(payload, 0x52, sizeof payload);
    assert(!probe_bench_board_store());
    flash[LEGACY - 1] = 0x5a;
    assert(probe_bench_board_provision(evidence) == BENCH_DENIED && !programs && !erases);
    flash[LEGACY - 1] = 0xff;
    fail_execution = true;
    assert(probe_bench_board_provision(evidence) == BENCH_IO && !programs && !erases);
    fail_execution = false;
    assert(probe_bench_board_provision(evidence) == BENCH_OK && programs == 1 && !erases);
    const bench_store *store = probe_bench_board_store();
    assert(store);
    assert(bench_store_replace(store, &workspace, BENCH_STORE_MODULE, "first", payload, sizeof payload) == BENCH_OK);
    assert(bench_store_read(store, &workspace, BENCH_STORE_MODULE, "first", 0, result, sizeof result) == BENCH_OK);
    assert(!memcmp(result, payload, sizeof result));
    fail_execution = true;
    assert(bench_store_replace(store, &workspace, BENCH_STORE_CONFIG, "fixture", payload, sizeof payload) == BENCH_IO);
    fail_execution = false;
    assert(bench_store_read(store, &workspace, BENCH_STORE_MODULE, "first", 0, result, sizeof result) == BENCH_OK);
    assert(!memcmp(result, payload, sizeof result));
    for (size_t offset = LEGACY; offset < FLASH_BYTES; ++offset) assert(flash[offset] == 0xa5);
    unsigned previous_erases = erases, previous_programs = programs;
    flash[OWNER] ^= 1;
    assert(!probe_bench_board_store());
    assert(bench_store_replace(store, &workspace, BENCH_STORE_CONFIG, "fixture", payload, sizeof payload) == BENCH_IO);
    assert(erases == previous_erases && programs == previous_programs);
    serial[0] = 'F';
    assert(!probe_bench_board_store());
    assert(probe_bench_board_provision(evidence) == BENCH_DENIED);
    assert(!munmap(flash, FLASH_BYTES));
}