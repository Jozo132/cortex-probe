#ifndef CORTEX_PROBE_STM32F103_FLASH_AGENT_H
#define CORTEX_PROBE_STM32F103_FLASH_AGENT_H

#include <stddef.h>
#include <stdint.h>

#define F103_FLASH_AGENT_COMPLETION_MAGIC 0x4652414du
#define F103_FLASH_AGENT_ABI_VERSION 1u
#define F103_FLASH_AGENT_MAILBOX_BYTES 512u
#define F103_FLASH_AGENT_MAILBOX_ADDRESS 0x20003e00u
#define F103_FLASH_AGENT_STACK_TOP 0x20005000u
#define F103_FLASH_AGENT_FLASH_BASE 0x08000000u
#define F103_FLASH_AGENT_FLASH_PAGE_BYTES 1024u
#define F103_FLASH_AGENT_IMAGE_BYTES 6956u
#define F103_FLASH_AGENT_PAGE_COUNT 7u
#define F103_FLASH_AGENT_PAYLOAD_BYTES (F103_FLASH_AGENT_PAGE_COUNT * F103_FLASH_AGENT_FLASH_PAGE_BYTES)
#define F103_FLASH_AGENT_PADDING_OFFSET 6952u
#define F103_FLASH_AGENT_ORIGINAL_HALFWORD 0x0001u
#define F103_FLASH_AGENT_PADDING_VALUE 0xa55au

_Static_assert(F103_FLASH_AGENT_PADDING_OFFSET + 2u <= F103_FLASH_AGENT_IMAGE_BYTES,
               "Reversible trial must be inside the observer image");

enum f103_flash_agent_operation {
    F103_FLASH_AGENT_OP_SKIP_IDENTICAL = 1u,
    F103_FLASH_AGENT_OP_PADDING_CYCLE = 2u,
    F103_FLASH_AGENT_OP_FORCE_REWRITE = 3u
};

enum f103_flash_agent_state {
    F103_FLASH_AGENT_STATE_IDLE = 0u,
    F103_FLASH_AGENT_STATE_RUNNING = 1u,
    F103_FLASH_AGENT_STATE_COMPLETE = 2u,
    F103_FLASH_AGENT_STATE_FAILED = 3u
};

enum f103_flash_agent_status {
    F103_FLASH_AGENT_STATUS_OK = 0u,
    F103_FLASH_AGENT_STATUS_BAD_ABI = 1u,
    F103_FLASH_AGENT_STATUS_INVALID_CONFIG = 2u,
    F103_FLASH_AGENT_STATUS_BAD_UID = 3u,
    F103_FLASH_AGENT_STATUS_BAD_DEVICE_ID = 4u,
    F103_FLASH_AGENT_STATUS_BAD_IMAGE = 5u,
    F103_FLASH_AGENT_STATUS_FLASH_NOT_LOCKED = 6u,
    F103_FLASH_AGENT_STATUS_FLASH_TIMEOUT = 7u,
    F103_FLASH_AGENT_STATUS_FLASH_ERROR = 8u,
    F103_FLASH_AGENT_STATUS_FLASH_MISMATCH = 9u,
    F103_FLASH_AGENT_STATUS_VERIFY_FAILED = 10u,
    F103_FLASH_AGENT_STATUS_LOCK_FAILED = 11u
};

typedef struct {
    uint32_t completion_magic;
    uint32_t abi_version;
    uint32_t mailbox_bytes;
    uint32_t request_sequence;
    uint32_t state;
    uint32_t status;
    uint32_t operation;
    uint32_t flash_address;
    uint32_t image_length;
    uint32_t expected_crc32;
    uint32_t expected_uid[3];
    uint32_t padding_offset;
    uint32_t padding_value;
    uint32_t pages_erased;
    uint32_t halfwords_programmed;
    uint32_t flash_poll_reads;
    uint32_t source_crc32;
    uint32_t readback_crc32;
    uint32_t final_flash_status;
    uint32_t flash_locked;
    uint32_t preserved_tail_crc32;
    uint32_t reserved[105];
} f103_flash_agent_mailbox_t;

_Static_assert(offsetof(f103_flash_agent_mailbox_t, pages_erased) == 60u, "result ABI offset");
_Static_assert(sizeof(f103_flash_agent_mailbox_t) == F103_FLASH_AGENT_MAILBOX_BYTES, "mailbox ABI size");

extern volatile f103_flash_agent_mailbox_t f103_flash_agent_mailbox;
extern uint8_t f103_flash_agent_payload[F103_FLASH_AGENT_PAYLOAD_BYTES];

uint32_t f103_flash_agent_execute(volatile f103_flash_agent_mailbox_t *mailbox);

#endif