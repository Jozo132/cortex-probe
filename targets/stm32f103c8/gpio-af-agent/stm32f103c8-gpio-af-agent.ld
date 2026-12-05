ENTRY(Agent_Reset_Handler)

MEMORY {
    AGENT (rwx)   : ORIGIN = 0x20000400, LENGTH = 0x2c00
    MAILBOX (rw)  : ORIGIN = 0x20003000, LENGTH = 0x1040
    STACK (rw)    : ORIGIN = 0x20004040, LENGTH = 0x0fc0
}

_agent_vector_start = ORIGIN(AGENT);
_agent_entry = Agent_Reset_Handler;
_agent_mailbox_start = ORIGIN(MAILBOX);
_agent_mailbox_end = ORIGIN(MAILBOX) + LENGTH(MAILBOX);
_agent_stack_bottom = ORIGIN(STACK);
_agent_stack_top = ORIGIN(STACK) + LENGTH(STACK);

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
    .ARM.exidx : { *(.ARM.exidx*) } > AGENT
    .data : { _agent_data_start = .; *(.data*) . = ALIGN(4); _agent_data_end = .; } > AGENT
    .bss (NOLOAD) : { _agent_bss_start = .; *(.bss*) *(COMMON) . = ALIGN(4); _agent_bss_end = .; } > AGENT
    .agent_mailbox ORIGIN(MAILBOX) (NOLOAD) : {
        KEEP(*(.agent_mailbox*))
        . = ORIGIN(MAILBOX) + LENGTH(MAILBOX);
    } > MAILBOX
    .agent_stack ORIGIN(STACK) (NOLOAD) : { . = ORIGIN(STACK) + LENGTH(STACK); } > STACK

    ASSERT(ADDR(.isr_vector) == ORIGIN(AGENT), "Vector table must begin at load address")
    ASSERT(_agent_bss_end <= ORIGIN(MAILBOX), "Agent overlaps mailbox")
    /DISCARD/ : { *(.comment) *(.note*) }
}
