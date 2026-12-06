ENTRY(reset)

MEMORY {
    FLASH (rx) : ORIGIN = 0x10000000, LENGTH = 1M
    SRAM (rwx) : ORIGIN = 0x20000000, LENGTH = 256K
    MAILBOX (rw) : ORIGIN = 0x20040000, LENGTH = 4K
}

SECTIONS {
    .vectors : { KEEP(*(.vectors)) } > FLASH
    .text : { *(.text .text.* .rodata .rodata.*) } > FLASH
    .data : { data_start = .; *(.data .data.*) data_end = .; } > SRAM AT> FLASH
    data_load = LOADADDR(.data);
    .bss (NOLOAD) : { bss_start = .; *(.bss .bss.* COMMON) bss_end = .; } > SRAM
    .mailbox (NOLOAD) : { KEEP(*(.mailbox)) } > MAILBOX
    /DISCARD/ : { *(.ARM.exidx* .ARM.extab*) }
}
ASSERT(bss_end <= 0x2003f000, "Runner SRAM overlaps its stack")