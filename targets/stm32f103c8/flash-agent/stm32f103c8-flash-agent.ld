ENTRY(Agent_Reset_Handler)

MEMORY {
    AGENT (rwx) : ORIGIN = 0x20000400, LENGTH = 0x3a00
    RESULT (rw) : ORIGIN = 0x20003e00, LENGTH = 0x0200
    STACK (rw) : ORIGIN = 0x20004000, LENGTH = 0x1000
}

_agent_vector_start = ORIGIN(AGENT);
_agent_entry = Agent_Reset_Handler;
_agent_stack_bottom = ORIGIN(STACK);
_agent_stack_top = ORIGIN(STACK) + LENGTH(STACK);
_agent_result_start = ORIGIN(RESULT);
_agent_result_end = ORIGIN(RESULT) + LENGTH(RESULT);

SECTIONS {
    .isr_vector ORIGIN(AGENT) : {
        KEEP(*(.isr_vector))
        . = ALIGN(256);
    } > AGENT
    .text : {
        *(.text*) *(.rodata*)
        _agent_return_trap = .;
        SHORT(0xbe00)
        SHORT(0xbe00)
        . = ALIGN(4);
    } > AGENT
    .flash_payload : {
        . = ALIGN(4);
        _agent_flash_payload_start = .;
        KEEP(*(.flash_payload))
        _agent_flash_payload_end = .;
    } > AGENT
    .ARM.exidx : { *(.ARM.exidx*) } > AGENT
    .data : { _agent_data_start = .; *(.data*) . = ALIGN(4); _agent_data_end = .; } > AGENT
    .bss (NOLOAD) : { _agent_bss_start = .; *(.bss*) *(COMMON) . = ALIGN(4); _agent_bss_end = .; } > AGENT
    .agent_result ORIGIN(RESULT) (NOLOAD) : {
        KEEP(*(.agent_result*));
        . = ORIGIN(RESULT) + LENGTH(RESULT);
    } > RESULT
    .agent_stack ORIGIN(STACK) (NOLOAD) : { . = ORIGIN(STACK) + LENGTH(STACK); } > STACK

    ASSERT(ADDR(.isr_vector) == ORIGIN(AGENT), "Vector table must begin at the agent load address")
    ASSERT((ADDR(.isr_vector) & 0xff) == 0, "Vector table must be 256-byte aligned")
    ASSERT(SIZEOF(.isr_vector) >= 8, "Vector table must contain initial SP and reset vector")
    ASSERT(SIZEOF(.flash_payload) == 7168, "Flash payload section must reserve exactly seven pages")
    ASSERT(_agent_bss_end <= ORIGIN(RESULT), "Agent image/data overlaps result region")
    ASSERT(_agent_result_end <= _agent_stack_bottom, "Result region overlaps stack")
    /DISCARD/ : { *(.comment) *(.note*) }
}