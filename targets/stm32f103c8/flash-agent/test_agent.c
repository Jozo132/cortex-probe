#include "agent.h"

#include <assert.h>
#include <stdio.h>
#include <string.h>

enum {
    TEST_FLASH_BYTES = 65536u,
    TEST_FLASH_SR = 0x4002200cu,
    TEST_FLASH_CR = 0x40022010u,
    TEST_FLASH_AR = 0x40022014u,
    TEST_FLASH_KEYR = 0x40022004u,
    TEST_UID = 0x1ffff7e8u,
    TEST_LOCK = 1u << 7,
    TEST_PG = 1u,
    TEST_PER = 1u << 1,
    TEST_MER = 1u << 2,
    TEST_STRT = 1u << 6,
    TEST_BSY = 1u,
    TEST_EOP = 1u << 5
};

#define TEST_DEVICE_ID 0xe0042000u

static uint8_t mock_flash[TEST_FLASH_BYTES];
static uint32_t mock_flash_sr;
static uint32_t mock_flash_cr;
static uint32_t mock_flash_ar;
static uint32_t mock_uid[3];
static uint32_t mock_erase_count;
static uint32_t mock_program_count;
static uint32_t mock_hold_busy;
static uint32_t mock_key_stage;
static uint32_t mock_forbidden_control_seen;
static uint32_t mock_fail_erase;

static uint32_t test_crc32(const uint8_t *bytes, uint32_t length) {
    uint32_t crc = 0xffffffffu;
    for (uint32_t index = 0; index < length; ++index) {
        crc ^= bytes[index];
        for (uint32_t bit = 0; bit < 8u; ++bit) {
            uint32_t mask = 0u - (crc & 1u);
            crc = (crc >> 1) ^ (0xedb88320u & mask);
        }
    }
    return crc ^ 0xffffffffu;
}

uint32_t f103_flash_agent_test_mmio_read(uint32_t address) {
    if (address == TEST_FLASH_SR) return mock_hold_busy ? TEST_BSY : mock_flash_sr;
    if (address == TEST_FLASH_CR) return mock_flash_cr;
    if (address == TEST_FLASH_AR) return mock_flash_ar;
    if (address == TEST_DEVICE_ID) return 0x20036410u;
    if (address >= TEST_UID && address < TEST_UID + 12u) {
        return mock_uid[(address - TEST_UID) / 4u];
    }
    return 0u;
}

void f103_flash_agent_test_mmio_write(uint32_t address, uint32_t value) {
    if (address == TEST_FLASH_SR) {
        mock_flash_sr &= ~value;
        return;
    }
    if (address == TEST_FLASH_KEYR) {
        if (value == 0x45670123u) mock_key_stage = 1u;
        else if (value == 0xcdef89abu && mock_key_stage == 1u) {
            mock_flash_cr &= ~TEST_LOCK;
            mock_key_stage = 0u;
        }
        return;
    }
    if (address == TEST_FLASH_AR) {
        mock_flash_ar = value;
        return;
    }
    if (address != TEST_FLASH_CR) return;
    mock_flash_cr = value;
    if ((value & (TEST_MER | (1u << 4) | (1u << 5))) != 0u) mock_forbidden_control_seen++;
    if ((value & (TEST_PER | TEST_STRT)) == (TEST_PER | TEST_STRT)) {
        assert((mock_flash_cr & TEST_LOCK) == 0u);
        assert(mock_flash_ar >= F103_FLASH_AGENT_FLASH_BASE);
        assert((mock_flash_ar - F103_FLASH_AGENT_FLASH_BASE) % F103_FLASH_AGENT_FLASH_PAGE_BYTES == 0u);
        if (mock_fail_erase) {
            mock_flash_sr = 1u << 2;
            return;
        }
        memset(mock_flash + mock_flash_ar - F103_FLASH_AGENT_FLASH_BASE, 0xff,
               F103_FLASH_AGENT_FLASH_PAGE_BYTES);
        mock_flash_sr = TEST_EOP;
        mock_erase_count++;
    }
}

uint8_t f103_flash_agent_test_flash_read8(uint32_t address) {
    assert(address >= F103_FLASH_AGENT_FLASH_BASE);
    assert(address - F103_FLASH_AGENT_FLASH_BASE < TEST_FLASH_BYTES);
    return mock_flash[address - F103_FLASH_AGENT_FLASH_BASE];
}

void f103_flash_agent_test_flash_write16(uint32_t address, uint16_t value) {
    assert((mock_flash_cr & TEST_PG) != 0u);
    assert((mock_flash_cr & TEST_LOCK) == 0u);
    assert(address >= F103_FLASH_AGENT_FLASH_BASE);
    assert(address - F103_FLASH_AGENT_FLASH_BASE + 1u < TEST_FLASH_BYTES);
    uint32_t offset = address - F103_FLASH_AGENT_FLASH_BASE;
    uint16_t previous = (uint16_t)mock_flash[offset] | (uint16_t)(mock_flash[offset + 1u] << 8);
    assert((previous & value) == value);
    mock_flash[offset] = (uint8_t)value;
    mock_flash[offset + 1u] = (uint8_t)(value >> 8);
    mock_flash_sr = TEST_EOP;
    mock_program_count++;
}

static void reset_fixture(void) {
    for (uint32_t index = 0; index < F103_FLASH_AGENT_PAYLOAD_BYTES; ++index) {
        f103_flash_agent_payload[index] = (uint8_t)(index * 37u + 11u);
    }
    f103_flash_agent_payload[F103_FLASH_AGENT_PADDING_OFFSET] = (uint8_t)F103_FLASH_AGENT_ORIGINAL_HALFWORD;
    f103_flash_agent_payload[F103_FLASH_AGENT_PADDING_OFFSET + 1u] = (uint8_t)(F103_FLASH_AGENT_ORIGINAL_HALFWORD >> 8);
    memset(mock_flash, 0x69, sizeof(mock_flash));
    memcpy(mock_flash, f103_flash_agent_payload, F103_FLASH_AGENT_IMAGE_BYTES);
    mock_flash_sr = 0u;
    mock_flash_cr = TEST_LOCK;
    mock_flash_ar = 0u;
    mock_uid[0] = 0x0037001fu;
    mock_uid[1] = 0x30343108u;
    mock_uid[2] = 0x42313039u;
    mock_erase_count = 0u;
    mock_program_count = 0u;
    mock_hold_busy = 0u;
    mock_key_stage = 0u;
    mock_forbidden_control_seen = 0u;
    mock_fail_erase = 0u;
    memset((void *)&f103_flash_agent_mailbox, 0, sizeof(f103_flash_agent_mailbox));
    f103_flash_agent_mailbox.abi_version = F103_FLASH_AGENT_ABI_VERSION;
    f103_flash_agent_mailbox.mailbox_bytes = F103_FLASH_AGENT_MAILBOX_BYTES;
    f103_flash_agent_mailbox.request_sequence = 1u;
    f103_flash_agent_mailbox.state = F103_FLASH_AGENT_STATE_IDLE;
    f103_flash_agent_mailbox.operation = F103_FLASH_AGENT_OP_SKIP_IDENTICAL;
    f103_flash_agent_mailbox.flash_address = F103_FLASH_AGENT_FLASH_BASE;
    f103_flash_agent_mailbox.image_length = F103_FLASH_AGENT_IMAGE_BYTES;
    f103_flash_agent_mailbox.expected_crc32 = test_crc32(
        f103_flash_agent_payload, F103_FLASH_AGENT_IMAGE_BYTES);
    f103_flash_agent_mailbox.expected_uid[0] = mock_uid[0];
    f103_flash_agent_mailbox.expected_uid[1] = mock_uid[1];
    f103_flash_agent_mailbox.expected_uid[2] = mock_uid[2];
}

static void test_identity_skip_has_zero_flash_writes(void) {
    reset_fixture();
    uint8_t before[F103_FLASH_AGENT_PAYLOAD_BYTES];
    memcpy(before, mock_flash, sizeof(before));
    assert(f103_flash_agent_execute(&f103_flash_agent_mailbox) == F103_FLASH_AGENT_STATUS_OK);
    assert(f103_flash_agent_mailbox.completion_magic == F103_FLASH_AGENT_COMPLETION_MAGIC);
    assert(f103_flash_agent_mailbox.pages_erased == 0u);
    assert(f103_flash_agent_mailbox.halfwords_programmed == 0u);
    assert(mock_erase_count == 0u && mock_program_count == 0u);
    assert(memcmp(mock_flash, before, sizeof(before)) == 0);
    assert(f103_flash_agent_mailbox.flash_locked == 1u);
    assert(mock_forbidden_control_seen == 0u);
}

static void test_forced_rewrite_preserves_last_page_tail(void) {
    reset_fixture();
    f103_flash_agent_mailbox.operation = F103_FLASH_AGENT_OP_FORCE_REWRITE;
    uint8_t tail[F103_FLASH_AGENT_FLASH_PAGE_BYTES -
                 (F103_FLASH_AGENT_IMAGE_BYTES % F103_FLASH_AGENT_FLASH_PAGE_BYTES)];
    uint32_t tail_start = F103_FLASH_AGENT_IMAGE_BYTES;
    memcpy(tail, mock_flash + tail_start, sizeof(tail));
    assert(f103_flash_agent_execute(&f103_flash_agent_mailbox) == F103_FLASH_AGENT_STATUS_OK);
    assert(f103_flash_agent_mailbox.pages_erased == F103_FLASH_AGENT_PAGE_COUNT);
    assert(f103_flash_agent_mailbox.halfwords_programmed > 0u);
    assert(mock_erase_count == F103_FLASH_AGENT_PAGE_COUNT);
    assert(memcmp(mock_flash, f103_flash_agent_payload, F103_FLASH_AGENT_IMAGE_BYTES) == 0);
    assert(memcmp(mock_flash + tail_start, tail, sizeof(tail)) == 0);
    assert(f103_flash_agent_mailbox.readback_crc32 == f103_flash_agent_mailbox.expected_crc32);
    assert(f103_flash_agent_mailbox.flash_locked == 1u);
    assert(mock_forbidden_control_seen == 0u);
}

static void test_padding_change_is_restored_with_page_contents(void) {
    reset_fixture();
    f103_flash_agent_mailbox.operation = F103_FLASH_AGENT_OP_PADDING_CYCLE;
    f103_flash_agent_mailbox.padding_offset = F103_FLASH_AGENT_PADDING_OFFSET;
    f103_flash_agent_mailbox.padding_value = F103_FLASH_AGENT_PADDING_VALUE;
    uint8_t before[F103_FLASH_AGENT_PAYLOAD_BYTES];
    memcpy(before, mock_flash, sizeof(before));
    assert(f103_flash_agent_execute(&f103_flash_agent_mailbox) == F103_FLASH_AGENT_STATUS_OK);
    assert(f103_flash_agent_mailbox.pages_erased == 2u);
    assert(mock_erase_count == 2u);
    assert(memcmp(mock_flash, before, sizeof(before)) == 0);
    assert(f103_flash_agent_mailbox.readback_crc32 == f103_flash_agent_mailbox.expected_crc32);
    assert(f103_flash_agent_mailbox.flash_locked == 1u);
    assert(mock_forbidden_control_seen == 0u);
}

static void test_bad_identity_and_busy_timeout_do_not_write_flash(void) {
    reset_fixture();
    f103_flash_agent_mailbox.expected_uid[1] ^= 1u;
    assert(f103_flash_agent_execute(&f103_flash_agent_mailbox) == F103_FLASH_AGENT_STATUS_BAD_UID);
    assert(mock_erase_count == 0u && mock_program_count == 0u);
    assert(f103_flash_agent_mailbox.flash_locked == 1u);

    reset_fixture();
    f103_flash_agent_mailbox.expected_crc32 ^= 1u;
    assert(f103_flash_agent_execute(&f103_flash_agent_mailbox) == F103_FLASH_AGENT_STATUS_BAD_IMAGE);
    assert(mock_erase_count == 0u && mock_program_count == 0u);
    assert(f103_flash_agent_mailbox.flash_locked == 1u);

    reset_fixture();
    f103_flash_agent_mailbox.flash_address += F103_FLASH_AGENT_FLASH_PAGE_BYTES;
    assert(f103_flash_agent_execute(&f103_flash_agent_mailbox) == F103_FLASH_AGENT_STATUS_INVALID_CONFIG);
    assert(mock_erase_count == 0u && mock_program_count == 0u);
    assert(f103_flash_agent_mailbox.flash_locked == 1u);

    reset_fixture();
    mock_hold_busy = 1u;
    assert(f103_flash_agent_execute(&f103_flash_agent_mailbox) == F103_FLASH_AGENT_STATUS_FLASH_TIMEOUT);
    assert(mock_erase_count == 0u && mock_program_count == 0u);
    assert(f103_flash_agent_mailbox.flash_locked == 1u);

    reset_fixture();
    f103_flash_agent_mailbox.operation = F103_FLASH_AGENT_OP_FORCE_REWRITE;
    mock_fail_erase = 1u;
    assert(f103_flash_agent_execute(&f103_flash_agent_mailbox) == F103_FLASH_AGENT_STATUS_FLASH_ERROR);
    assert(mock_program_count == 0u);
    assert(f103_flash_agent_mailbox.flash_locked == 1u);
    assert(mock_forbidden_control_seen == 0u);
}

int main(void) {
    test_identity_skip_has_zero_flash_writes();
    test_forced_rewrite_preserves_last_page_tail();
    test_padding_change_is_restored_with_page_contents();
    test_bad_identity_and_busy_timeout_do_not_write_flash();
    puts("F103 SRAM flash-agent tests passed");
    return 0;
}