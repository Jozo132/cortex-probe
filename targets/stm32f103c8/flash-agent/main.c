#include "agent.h"

#ifndef F103_FLASH_AGENT_TEST
#define MMIO_READ(address) (*(volatile uint32_t *)(uintptr_t)(address))
#define MMIO_WRITE(address, value) (*(volatile uint32_t *)(uintptr_t)(address) = (value))
#define FLASH_READ8(address) (*(volatile uint8_t *)(uintptr_t)(address))
#define FLASH_WRITE16(address, value) (*(volatile uint16_t *)(uintptr_t)(address) = (value))
#else
extern uint32_t f103_flash_agent_test_mmio_read(uint32_t address);
extern void f103_flash_agent_test_mmio_write(uint32_t address, uint32_t value);
extern uint8_t f103_flash_agent_test_flash_read8(uint32_t address);
extern void f103_flash_agent_test_flash_write16(uint32_t address, uint16_t value);
#define MMIO_READ(address) f103_flash_agent_test_mmio_read(address)
#define MMIO_WRITE(address, value) f103_flash_agent_test_mmio_write((address), (value))
#define FLASH_READ8(address) f103_flash_agent_test_flash_read8(address)
#define FLASH_WRITE16(address, value) f103_flash_agent_test_flash_write16((address), (value))
#endif

enum {
    FLASH_KEYR = 0x40022004u,
    FLASH_SR = 0x4002200cu,
    FLASH_CR = 0x40022010u,
    FLASH_AR = 0x40022014u,
    FLASH_SR_BSY = 1u,
    FLASH_SR_PGERR = 1u << 2,
    FLASH_SR_WRPRTERR = 1u << 4,
    FLASH_SR_EOP = 1u << 5,
    FLASH_SR_ERRORS = FLASH_SR_PGERR | FLASH_SR_WRPRTERR,
    FLASH_CR_PG = 1u,
    FLASH_CR_PER = 1u << 1,
    FLASH_CR_STRT = 1u << 6,
    FLASH_CR_LOCK = 1u << 7,
    FLASH_SR_CLEAR = FLASH_SR_EOP | FLASH_SR_ERRORS,
    EXPECTED_DEVICE_ID = 0x20036410u,
    MAX_PROGRAM_POLLS = 1000000u,
    MAX_ERASE_POLLS = 8000000u
};

#define DEVICE_ID_ADDRESS 0xe0042000u
#define UID_ADDRESS 0x1ffff7e8u

#ifdef F103_FLASH_AGENT_TEST
#define FLASH_AGENT_DMB() __asm volatile("" ::: "memory")
#else
#define FLASH_AGENT_DMB() __asm volatile("dmb" ::: "memory")
#endif

volatile f103_flash_agent_mailbox_t f103_flash_agent_mailbox
    __attribute__((section(".agent_result"), aligned(4), used));

uint8_t f103_flash_agent_payload[F103_FLASH_AGENT_PAYLOAD_BYTES]
    __attribute__((section(".flash_payload"), aligned(4), used)) = { 0u };

static uint8_t page_buffer[F103_FLASH_AGENT_FLASH_PAGE_BYTES] __attribute__((aligned(4), used));

static uint32_t crc32_bytes(const uint8_t *bytes, uint32_t length) {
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

static uint32_t flash_crc32(uint32_t address, uint32_t length) {
    uint32_t crc = 0xffffffffu;
    for (uint32_t index = 0; index < length; ++index) {
        crc ^= FLASH_READ8(address + index);
        for (uint32_t bit = 0; bit < 8u; ++bit) {
            uint32_t mask = 0u - (crc & 1u);
            crc = (crc >> 1) ^ (0xedb88320u & mask);
        }
    }
    return crc ^ 0xffffffffu;
}

static uint32_t wait_flash_ready(volatile f103_flash_agent_mailbox_t *mailbox,
                                 uint32_t poll_limit) {
    for (uint32_t poll = 0; poll < poll_limit; ++poll) {
        uint32_t status = MMIO_READ(FLASH_SR);
        mailbox->flash_poll_reads++;
        mailbox->final_flash_status = status;
        if ((status & FLASH_SR_BSY) == 0u) {
            return (status & FLASH_SR_ERRORS) == 0u ?
                F103_FLASH_AGENT_STATUS_OK : F103_FLASH_AGENT_STATUS_FLASH_ERROR;
        }
    }
    return F103_FLASH_AGENT_STATUS_FLASH_TIMEOUT;
}

static uint32_t unlock_flash(void) {
    if ((MMIO_READ(FLASH_CR) & FLASH_CR_LOCK) == 0u) return F103_FLASH_AGENT_STATUS_OK;
    MMIO_WRITE(FLASH_KEYR, 0x45670123u);
    MMIO_WRITE(FLASH_KEYR, 0xcdef89abu);
    return (MMIO_READ(FLASH_CR) & FLASH_CR_LOCK) == 0u ?
        F103_FLASH_AGENT_STATUS_OK : F103_FLASH_AGENT_STATUS_FLASH_ERROR;
}

static uint32_t lock_flash(void) {
    uint32_t control = MMIO_READ(FLASH_CR);
    control &= ~(FLASH_CR_PG | FLASH_CR_PER | FLASH_CR_STRT);
    MMIO_WRITE(FLASH_CR, control | FLASH_CR_LOCK);
    return (MMIO_READ(FLASH_CR) & FLASH_CR_LOCK) != 0u;
}

static uint32_t erase_page(volatile f103_flash_agent_mailbox_t *mailbox,
                           uint32_t address) {
    uint32_t status = wait_flash_ready(mailbox, MAX_ERASE_POLLS);
    if (status != F103_FLASH_AGENT_STATUS_OK) return status;
    MMIO_WRITE(FLASH_SR, FLASH_SR_CLEAR);
    MMIO_WRITE(FLASH_CR, FLASH_CR_PER);
    MMIO_WRITE(FLASH_AR, address);
    MMIO_WRITE(FLASH_CR, FLASH_CR_PER | FLASH_CR_STRT);
    status = wait_flash_ready(mailbox, MAX_ERASE_POLLS);
    MMIO_WRITE(FLASH_CR, 0u);
    if (status != F103_FLASH_AGENT_STATUS_OK) return status;
    if ((mailbox->final_flash_status & FLASH_SR_EOP) == 0u) {
        return F103_FLASH_AGENT_STATUS_FLASH_ERROR;
    }
    mailbox->pages_erased++;
    return F103_FLASH_AGENT_STATUS_OK;
}

static uint32_t program_page(volatile f103_flash_agent_mailbox_t *mailbox,
                             uint32_t address) {
    uint32_t status = erase_page(mailbox, address);
    if (status != F103_FLASH_AGENT_STATUS_OK) return status;
    for (uint32_t offset = 0; offset < F103_FLASH_AGENT_FLASH_PAGE_BYTES; offset += 2u) {
        uint16_t value = (uint16_t)page_buffer[offset] |
            (uint16_t)((uint16_t)page_buffer[offset + 1u] << 8);
        if (value == 0xffffu) continue;
        status = wait_flash_ready(mailbox, MAX_PROGRAM_POLLS);
        if (status != F103_FLASH_AGENT_STATUS_OK) break;
        MMIO_WRITE(FLASH_SR, FLASH_SR_CLEAR);
        MMIO_WRITE(FLASH_CR, FLASH_CR_PG);
        FLASH_WRITE16(address + offset, value);
        FLASH_AGENT_DMB();
        status = wait_flash_ready(mailbox, MAX_PROGRAM_POLLS);
        MMIO_WRITE(FLASH_CR, 0u);
        if (status != F103_FLASH_AGENT_STATUS_OK) break;
        if ((mailbox->final_flash_status & FLASH_SR_EOP) == 0u) {
            status = F103_FLASH_AGENT_STATUS_FLASH_ERROR;
            break;
        }
        mailbox->halfwords_programmed++;
    }
    return status;
}

static void read_page(uint32_t address) {
    for (uint32_t offset = 0; offset < F103_FLASH_AGENT_FLASH_PAGE_BYTES; ++offset) {
        page_buffer[offset] = FLASH_READ8(address + offset);
    }
}

static uint32_t verify_page(uint32_t address) {
    for (uint32_t offset = 0; offset < F103_FLASH_AGENT_FLASH_PAGE_BYTES; ++offset) {
        if (FLASH_READ8(address + offset) != page_buffer[offset]) {
            return F103_FLASH_AGENT_STATUS_VERIFY_FAILED;
        }
    }
    return F103_FLASH_AGENT_STATUS_OK;
}

static uint32_t verify_image(volatile f103_flash_agent_mailbox_t *mailbox) {
    mailbox->readback_crc32 = flash_crc32(F103_FLASH_AGENT_FLASH_BASE,
                                          F103_FLASH_AGENT_IMAGE_BYTES);
    if (mailbox->readback_crc32 != mailbox->expected_crc32) {
        return F103_FLASH_AGENT_STATUS_VERIFY_FAILED;
    }
    return F103_FLASH_AGENT_STATUS_OK;
}

static uint32_t rewrite_image(volatile f103_flash_agent_mailbox_t *mailbox) {
    for (uint32_t page_index = 0; page_index < F103_FLASH_AGENT_PAGE_COUNT; ++page_index) {
        uint32_t page_address = F103_FLASH_AGENT_FLASH_BASE +
            page_index * F103_FLASH_AGENT_FLASH_PAGE_BYTES;
        uint32_t image_offset = page_index * F103_FLASH_AGENT_FLASH_PAGE_BYTES;
        read_page(page_address);
        uint32_t remaining = F103_FLASH_AGENT_IMAGE_BYTES - image_offset;
        uint32_t copy_length = remaining < F103_FLASH_AGENT_FLASH_PAGE_BYTES ?
            remaining : F103_FLASH_AGENT_FLASH_PAGE_BYTES;
        if (page_index == F103_FLASH_AGENT_PAGE_COUNT - 1u) {
            mailbox->preserved_tail_crc32 = crc32_bytes(
                page_buffer + copy_length, F103_FLASH_AGENT_FLASH_PAGE_BYTES - copy_length);
        }
        for (uint32_t index = 0; index < copy_length; ++index) {
            page_buffer[index] = f103_flash_agent_payload[image_offset + index];
        }
        uint32_t status = program_page(mailbox, page_address);
        if (status != F103_FLASH_AGENT_STATUS_OK) return status;
        status = verify_page(page_address);
        if (status != F103_FLASH_AGENT_STATUS_OK) return status;
    }
    return verify_image(mailbox);
}

static uint32_t run_padding_cycle(volatile f103_flash_agent_mailbox_t *mailbox) {
    const uint32_t page_address = F103_FLASH_AGENT_FLASH_BASE +
        (F103_FLASH_AGENT_PADDING_OFFSET / F103_FLASH_AGENT_FLASH_PAGE_BYTES) *
        F103_FLASH_AGENT_FLASH_PAGE_BYTES;
    const uint32_t page_offset = F103_FLASH_AGENT_PADDING_OFFSET %
        F103_FLASH_AGENT_FLASH_PAGE_BYTES;
    read_page(page_address);
    uint16_t original = (uint16_t)page_buffer[page_offset] |
        (uint16_t)((uint16_t)page_buffer[page_offset + 1u] << 8);
    if (original != 0xffffu) return F103_FLASH_AGENT_STATUS_FLASH_MISMATCH;
    page_buffer[page_offset] = (uint8_t)F103_FLASH_AGENT_PADDING_VALUE;
    page_buffer[page_offset + 1u] = (uint8_t)(F103_FLASH_AGENT_PADDING_VALUE >> 8);
    uint32_t status = program_page(mailbox, page_address);
    if (status != F103_FLASH_AGENT_STATUS_OK) return status;
    status = verify_page(page_address);
    if (status != F103_FLASH_AGENT_STATUS_OK) return status;
    status = verify_image(mailbox);
    if (status != F103_FLASH_AGENT_STATUS_OK) return status;
    read_page(page_address);
    if (page_buffer[page_offset] != (uint8_t)F103_FLASH_AGENT_PADDING_VALUE ||
        page_buffer[page_offset + 1u] != (uint8_t)(F103_FLASH_AGENT_PADDING_VALUE >> 8)) {
        return F103_FLASH_AGENT_STATUS_VERIFY_FAILED;
    }
    page_buffer[page_offset] = (uint8_t)original;
    page_buffer[page_offset + 1u] = (uint8_t)(original >> 8);
    status = program_page(mailbox, page_address);
    if (status != F103_FLASH_AGENT_STATUS_OK) return status;
    status = verify_page(page_address);
    if (status != F103_FLASH_AGENT_STATUS_OK) return status;
    return verify_image(mailbox);
}

static uint32_t validate_request(volatile f103_flash_agent_mailbox_t *mailbox) {
    if (mailbox->completion_magic != 0u ||
        mailbox->abi_version != F103_FLASH_AGENT_ABI_VERSION ||
        mailbox->mailbox_bytes != F103_FLASH_AGENT_MAILBOX_BYTES) {
        return F103_FLASH_AGENT_STATUS_BAD_ABI;
    }
    if (mailbox->request_sequence == 0u || mailbox->state != F103_FLASH_AGENT_STATE_IDLE ||
        mailbox->flash_address != F103_FLASH_AGENT_FLASH_BASE ||
        mailbox->image_length != F103_FLASH_AGENT_IMAGE_BYTES) {
        return F103_FLASH_AGENT_STATUS_INVALID_CONFIG;
    }
    for (uint32_t index = 0; index < 3u; ++index) {
        uint32_t expected = index == 0u ? 0x0037001fu :
            index == 1u ? 0x30343108u : 0x42313039u;
        if (mailbox->expected_uid[index] != expected ||
            MMIO_READ(UID_ADDRESS + index * 4u) != expected) {
            return F103_FLASH_AGENT_STATUS_BAD_UID;
        }
    }
    if (MMIO_READ(DEVICE_ID_ADDRESS) != EXPECTED_DEVICE_ID) {
        return F103_FLASH_AGENT_STATUS_BAD_DEVICE_ID;
    }
    for (uint32_t index = 0; index < 105u; ++index) {
        if (mailbox->reserved[index] != 0u) return F103_FLASH_AGENT_STATUS_INVALID_CONFIG;
    }
    if (mailbox->operation == F103_FLASH_AGENT_OP_PADDING_CYCLE) {
        if (mailbox->padding_offset != F103_FLASH_AGENT_PADDING_OFFSET ||
            mailbox->padding_value != F103_FLASH_AGENT_PADDING_VALUE) {
            return F103_FLASH_AGENT_STATUS_INVALID_CONFIG;
        }
    } else if (mailbox->operation == F103_FLASH_AGENT_OP_SKIP_IDENTICAL ||
               mailbox->operation == F103_FLASH_AGENT_OP_FORCE_REWRITE) {
        if (mailbox->padding_offset != 0u || mailbox->padding_value != 0u) {
            return F103_FLASH_AGENT_STATUS_INVALID_CONFIG;
        }
    } else {
        return F103_FLASH_AGENT_STATUS_INVALID_CONFIG;
    }
    mailbox->source_crc32 = crc32_bytes(f103_flash_agent_payload,
                                        F103_FLASH_AGENT_IMAGE_BYTES);
    if (mailbox->source_crc32 != mailbox->expected_crc32) {
        return F103_FLASH_AGENT_STATUS_BAD_IMAGE;
    }
    return F103_FLASH_AGENT_STATUS_OK;
}

static void publish_completion(volatile f103_flash_agent_mailbox_t *mailbox,
                               uint32_t status) {
    mailbox->status = status;
    mailbox->state = status == F103_FLASH_AGENT_STATUS_OK ?
        F103_FLASH_AGENT_STATE_COMPLETE : F103_FLASH_AGENT_STATE_FAILED;
    FLASH_AGENT_DMB();
    mailbox->completion_magic = F103_FLASH_AGENT_COMPLETION_MAGIC;
}

uint32_t f103_flash_agent_execute(volatile f103_flash_agent_mailbox_t *mailbox) {
    uint32_t status = validate_request(mailbox);
    mailbox->state = F103_FLASH_AGENT_STATE_RUNNING;
    if (status == F103_FLASH_AGENT_STATUS_OK) {
        status = wait_flash_ready(mailbox, MAX_ERASE_POLLS);
    }
    if (status == F103_FLASH_AGENT_STATUS_OK &&
        (MMIO_READ(FLASH_CR) & FLASH_CR_LOCK) == 0u) {
        status = F103_FLASH_AGENT_STATUS_FLASH_NOT_LOCKED;
    }
    if (status == F103_FLASH_AGENT_STATUS_OK &&
        flash_crc32(F103_FLASH_AGENT_FLASH_BASE, F103_FLASH_AGENT_IMAGE_BYTES) !=
            mailbox->expected_crc32) {
        status = F103_FLASH_AGENT_STATUS_FLASH_MISMATCH;
    }
    if (status == F103_FLASH_AGENT_STATUS_OK &&
        mailbox->operation != F103_FLASH_AGENT_OP_SKIP_IDENTICAL) {
        status = unlock_flash();
        if (status == F103_FLASH_AGENT_STATUS_OK) {
            status = mailbox->operation == F103_FLASH_AGENT_OP_PADDING_CYCLE ?
                run_padding_cycle(mailbox) : rewrite_image(mailbox);
        }
    }
    if (status == F103_FLASH_AGENT_STATUS_OK &&
        mailbox->operation == F103_FLASH_AGENT_OP_SKIP_IDENTICAL) {
        mailbox->readback_crc32 = flash_crc32(F103_FLASH_AGENT_FLASH_BASE,
                                              F103_FLASH_AGENT_IMAGE_BYTES);
    }
    if (lock_flash() == 0u) status = F103_FLASH_AGENT_STATUS_LOCK_FAILED;
    mailbox->flash_locked = (MMIO_READ(FLASH_CR) & FLASH_CR_LOCK) != 0u;
    mailbox->final_flash_status = MMIO_READ(FLASH_SR);
    publish_completion(mailbox, status);
    return status;
}

#ifndef F103_FLASH_AGENT_TEST
_Static_assert(sizeof(uintptr_t) == 4u, "Cortex-M vectors require 32-bit pointers");

extern uint32_t _agent_stack_top;
void Agent_Reset_Handler(void);

__attribute__((section(".isr_vector"), used))
static const uintptr_t vectors[] = {
    (uintptr_t)&_agent_stack_top,
    (uintptr_t)Agent_Reset_Handler
};

void Agent_Reset_Handler(void) {
    __asm volatile("cpsid i" ::: "memory");
    (void)f103_flash_agent_execute(&f103_flash_agent_mailbox);
    for (;;) __asm volatile("nop");
}
#endif