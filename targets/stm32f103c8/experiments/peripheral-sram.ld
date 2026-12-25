ENTRY(Reset_Handler)
MEMORY { SRAM (rwx) : ORIGIN = 0x20000000, LENGTH = 12K }
SECTIONS {
    .text : {
        KEEP(*(.isr_vector))
        . = ALIGN(256);
        *(.text*) *(.rodata*)
        . = ALIGN(4);
    } > SRAM
    /DISCARD/ : { *(.comment) *(.note*) *(.ARM.exidx*) }
}
