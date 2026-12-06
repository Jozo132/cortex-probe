ENTRY(reset)

SECTIONS {
    .vectors 0x10000000 : { KEEP(*(.vectors)) }
    .text : { *(.text .text.* .rodata .rodata.*) }
    .data 0x20000000 : { *(.data .data.*) }
    .bss : { *(.bss .bss.* COMMON) }
    /DISCARD/ : { *(.ARM.exidx* .ARM.extab*) }
}