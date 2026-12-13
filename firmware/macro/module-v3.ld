ENTRY(macro_main)

SECTIONS {
    . = MACRO_BASE;
    .macro : {
        KEEP(*(.text.macro_main))
        *(.text .text.* .rodata .rodata.*)
    }
    . = MACRO_BASE + 81920;
    .data : { *(.data .data.*) }
    .bss (NOLOAD) : { *(.bss .bss.* COMMON) }
    .unsupported : {
        *(.preinit_array* .init_array* .fini_array* .ctors* .dtors*)
        *(.init .fini .got .got.* .plt .iplt .igot.plt)
    }
    .unsupported_rel : { *(.rel.*) }
    .unsupported_rela : { *(.rela.*) }
    /DISCARD/ : { *(.ARM.attributes .comment .note* .debug* .ARM.exidx* .ARM.extab*) }
    ASSERT(DEFINED(macro_main), "missing macro_main")
    ASSERT(SIZEOF(.unsupported) == 0, "unsupported module initialization or relocation")
    ASSERT(SIZEOF(.unsupported_rel) == 0 && SIZEOF(.unsupported_rela) == 0, "unsupported relocations")
    ASSERT(SIZEOF(.macro) <= 65536, "module exceeds executable slot")
    ASSERT(. <= MACRO_BASE + 98304, "module exceeds private data slot")
}