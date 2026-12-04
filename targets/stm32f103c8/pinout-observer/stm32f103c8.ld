ENTRY(Reset_Handler)

MEMORY {
    FLASH (rx) : ORIGIN = 0x08000000, LENGTH = 64K
    SRAM (rwx) : ORIGIN = 0x20000000, LENGTH = 20K
}

_stack_top = ORIGIN(SRAM) + LENGTH(SRAM);
SECTIONS {
    .isr_vector : { KEEP(*(.isr_vector)) } > FLASH
    .text : { *(.text*) *(.rodata*) . = ALIGN(4); } > FLASH
    .ARM.exidx : { *(.ARM.exidx*) } > FLASH
    .mailbox (NOLOAD) : { KEEP(*(.mailbox)) } > SRAM
    .runtime_mailbox 0x20000100 (NOLOAD) : { KEEP(*(.runtime_mailbox)) } > SRAM
    .experiment 0x20000400 (NOLOAD) : { . += 0x1000; } > SRAM
    .data : { _data_start = .; *(.data*) . = ALIGN(4); _data_end = .; } > SRAM AT> FLASH
    _data_load = LOADADDR(.data);
    .bss (NOLOAD) : { _bss_start = .; *(.bss*) *(COMMON) . = ALIGN(4); _bss_end = .; } > SRAM
    ASSERT(SIZEOF(.mailbox) == 24, "Pinout mailbox must occupy the first 24 SRAM bytes")
    ASSERT(SIZEOF(.runtime_mailbox) == 216, "Unexpected runtime mailbox size")
    ASSERT(_bss_end <= _stack_top - 1024, "Reserve at least 1 KiB of stack")
    /DISCARD/ : { *(.comment) *(.note*) }
}