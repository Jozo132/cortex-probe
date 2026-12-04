typedef unsigned int uint32_t;
typedef unsigned int uintptr_t;
_Static_assert(sizeof(uint32_t) == 4 && sizeof(void *) == 4, "Expected 32-bit Cortex-M");

extern uint32_t _stack_top, _data_load, _data_start, _data_end, _bss_start, _bss_end;
int main(void);
void Exti_Handler(void);

void Default_Handler(void) {
    for (;;) {}
}

void Reset_Handler(void) {
    __asm__ volatile("cpsid i");
    uint32_t *source = &_data_load;
    for (uint32_t *destination = &_data_start; destination < &_data_end; ++destination) *destination = *source++;
    for (uint32_t *destination = &_bss_start; destination < &_bss_end; ++destination) *destination = 0;
    main();
    for (;;) {}
}

__attribute__((section(".isr_vector"), used)) const uintptr_t vectors[57] = {
    (uintptr_t)&_stack_top, (uintptr_t)Reset_Handler,
    (uintptr_t)Default_Handler, (uintptr_t)Default_Handler,
    (uintptr_t)Default_Handler, (uintptr_t)Default_Handler,
    (uintptr_t)Default_Handler, 0, 0, 0, 0,
    (uintptr_t)Default_Handler, (uintptr_t)Default_Handler, 0,
    (uintptr_t)Default_Handler, (uintptr_t)Default_Handler,
    [16 + 6] = (uintptr_t)Exti_Handler, [16 + 7] = (uintptr_t)Exti_Handler,
    [16 + 8] = (uintptr_t)Exti_Handler, [16 + 9] = (uintptr_t)Exti_Handler,
    [16 + 10] = (uintptr_t)Exti_Handler, [16 + 23] = (uintptr_t)Exti_Handler,
    [16 + 40] = (uintptr_t)Exti_Handler
};