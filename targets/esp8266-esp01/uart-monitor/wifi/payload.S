.section .iram.text.monitor_payload,"ax",@progbits
.balign 4
.global _payload
.type _payload,@object
_payload:
    .space 1024
.size _payload, . - _payload
