ENTRY(Reset_Handler)

MEMORY {
    CODE (rwx)    : ORIGIN = 0x20000400, LENGTH = 0x1c00
    WORK (rw)     : ORIGIN = 0x20002000, LENGTH = 0x1000
    MAILBOX (rw)  : ORIGIN = 0x20003000, LENGTH = 0x0100
    STACK (rw)    : ORIGIN = 0x20004000, LENGTH = 0x1000
}

_stack_top = ORIGIN(STACK) + LENGTH(STACK);

SECTIONS {
    .isr_vector ORIGIN(CODE) : {
        KEEP(*(.isr_vector))
        . = ALIGN(256);
    } > CODE
    .text : {
        *(.text*) *(.rodata*)
        . = ALIGN(4);
    } > CODE
    .data : { *(.data*) . = ALIGN(4); } > CODE
    .bss (NOLOAD) : { *(.bss*) *(COMMON) . = ALIGN(4); } > WORK
    /DISCARD/ : { *(.comment) *(.note*) *(.ARM.exidx*) }
}
