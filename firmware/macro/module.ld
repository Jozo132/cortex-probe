ENTRY(macro_main)

SECTIONS {
    . = MACRO_BASE;
    .macro : {
        KEEP(*(.text.macro_main))
        *(.text .text.* .rodata .rodata.*)
    }
    .unsupported : {
        *(.data .data.* .bss .bss.* COMMON)
        *(.preinit_array* .init_array* .fini_array* .ctors* .dtors*)
        *(.init .fini .got .got.* .plt .iplt .igot.plt .rel.* .rela.*)
    }
    /DISCARD/ : { *(.ARM.attributes .comment .note* .debug* .ARM.exidx* .ARM.extab*) }
    ASSERT(DEFINED(macro_main), "missing macro_main")
    ASSERT(SIZEOF(.unsupported) == 0, "unsupported module storage or initialization")
    ASSERT(SIZEOF(.macro) <= 4096, "module exceeds SRAM slot")
}