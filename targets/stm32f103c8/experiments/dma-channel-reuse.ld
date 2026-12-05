ENTRY(Reset_Handler)

MEMORY {
    FLASH (rx) : ORIGIN = 0x08000000, LENGTH = 64K
    SRAM (rw) : ORIGIN = 0x20000000, LENGTH = 20K
}

_stack_top = ORIGIN(SRAM) + LENGTH(SRAM);
SECTIONS {
    .isr_vector : { KEEP(*(.isr_vector)) } > FLASH
    .text : { *(.text*) *(.rodata*) } > FLASH
    .mailbox (NOLOAD) : { *(.mailbox) } > SRAM
    .dma_buffers (NOLOAD) : { *(.dma_buffers) } > SRAM
    ASSERT(SIZEOF(.mailbox) == 76, "Unexpected DMA mailbox size")
    ASSERT(SIZEOF(.dma_buffers) == 96, "Unexpected DMA buffer size")
}