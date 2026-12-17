ENTRY(_start)
PROVIDE(rom_i2c_readReg_Mask = 0x4000729c);
PROVIDE(rom_i2c_writeReg_Mask = 0x4000730c);
MEMORY {
  iram (rx) : ORIGIN = 0x40100000, LENGTH = 31K
  payload (rx) : ORIGIN = 0x40107c00, LENGTH = 1K
  dram (rw) : ORIGIN = 0x3ffe8000, LENGTH = 64K
}
SECTIONS {
  .text : ALIGN(4) { *(.literal.entry) KEEP(*(.text.entry)) *(.literal .literal.*) *(.text .text.*) . = ALIGN(4); } >iram
  .payload (NOLOAD) : ALIGN(4) { _payload = .; . += LENGTH(payload); } >payload
  .data : ALIGN(4) { *(.rodata .rodata.*) *(.data .data.*) . = ALIGN(4); } >dram
  .bss (NOLOAD) : ALIGN(4) { _bss_start = .; *(.bss .bss.*) *(COMMON) . = ALIGN(4); _bss_end = .; } >dram
  /DISCARD/ : { *(.comment) *(.note*) *(.eh_frame*) *(.xtensa.info) }
}
