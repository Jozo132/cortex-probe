#include <stdint.h>

#define REGISTER(address) (*(volatile uint32_t *)(address))
#define RCC_AHBENR 0x40021014u
#define DMA1_ISR 0x40020000u
#define DMA1_IFCR 0x40020004u
#define DMA1_CCR1 0x40020008u
#define DMA1_CNDTR1 0x4002000cu
#define DMA1_CPAR1 0x40020010u
#define DMA1_CMAR1 0x40020014u
#define DMA_CCR_ENABLE (1u << 0)
#define DMA_CCR_MINC (1u << 7)
#define DMA_CCR_PINC (1u << 6)
#define DMA_CCR_MEM2MEM (1u << 14)
#define DMA_CCR_WORDS (2u << 8 | 2u << 10)
#define DMA_ISR_TCIF1 (1u << 1)
#define DMA_IFCR_CGIF1 0x0fu
#define GUARD 0xa55aa55au

extern uint32_t _stack_top;
void Reset_Handler(void);

__attribute__((section(".isr_vector"), used))
static const uintptr_t vectors[] = { (uintptr_t)&_stack_top, (uintptr_t)Reset_Handler };

__attribute__((section(".mailbox"), used))
static volatile uint32_t mailbox[19];

__attribute__((section(".dma_buffers"), used))
static volatile struct {
    uint32_t source1GuardBefore;
    uint32_t source1[4];
    uint32_t source1GuardAfter;
    uint32_t source2GuardBefore;
    uint32_t source2[4];
    uint32_t source2GuardAfter;
    uint32_t destination1GuardBefore;
    uint32_t destination1[4];
    uint32_t destination1GuardAfter;
    uint32_t destination2GuardBefore;
    uint32_t destination2[4];
    uint32_t destination2GuardAfter;
} buffers;

static uint32_t completedTransfers;

static void copy_words(volatile uint32_t *destination, const volatile uint32_t *source, uint32_t count) {
    for (uint32_t index = 0; index < count; ++index) destination[index] = source[index];
}

static void transfer(volatile uint32_t *destination, const volatile uint32_t *source, uint32_t count) {
#ifdef DMA_CHANNEL_REUSE_BASELINE
    if (completedTransfers) return;
#endif
#ifdef DMA_EMULATOR_SHIM
    copy_words(destination, source, count);
#else
    REGISTER(RCC_AHBENR) |= 1u;
    REGISTER(DMA1_CCR1) = 0;
    REGISTER(DMA1_IFCR) = DMA_IFCR_CGIF1;
    REGISTER(DMA1_CPAR1) = (uintptr_t)source;
    REGISTER(DMA1_CMAR1) = (uintptr_t)destination;
    REGISTER(DMA1_CNDTR1) = count;
    REGISTER(DMA1_CCR1) = DMA_CCR_MEM2MEM | DMA_CCR_WORDS | DMA_CCR_PINC | DMA_CCR_MINC | DMA_CCR_ENABLE;
    while (!(REGISTER(DMA1_ISR) & DMA_ISR_TCIF1)) {}
    REGISTER(DMA1_CCR1) = 0;
    REGISTER(DMA1_IFCR) = DMA_IFCR_CGIF1;
#endif
    ++completedTransfers;
}

static void initialize_buffers(void) {
    buffers.source1GuardBefore = GUARD;
    buffers.source1[0] = 0x10203040u;
    buffers.source1[1] = 0x50607080u;
    buffers.source1[2] = 0x90a0b0c0u;
    buffers.source1[3] = 0xd0e0f001u;
    buffers.source1GuardAfter = GUARD;
    buffers.source2GuardBefore = GUARD;
    buffers.source2[0] = 0x13579bdfu;
    buffers.source2[1] = 0x2468ace0u;
    buffers.source2[2] = 0xdeadbeefu;
    buffers.source2[3] = 0xc001d00du;
    buffers.source2GuardAfter = GUARD;
    buffers.destination1GuardBefore = GUARD;
    buffers.destination1[0] = 0xccccccccu;
    buffers.destination1[1] = 0xccccccccu;
    buffers.destination1[2] = 0xccccccccu;
    buffers.destination1[3] = 0xccccccccu;
    buffers.destination1GuardAfter = GUARD;
    buffers.destination2GuardBefore = GUARD;
    buffers.destination2[0] = 0xccccccccu;
    buffers.destination2[1] = 0xccccccccu;
    buffers.destination2[2] = 0xccccccccu;
    buffers.destination2[3] = 0xccccccccu;
    buffers.destination2GuardAfter = GUARD;
}

void Reset_Handler(void) {
    mailbox[0] = 0;
    initialize_buffers();
    transfer(buffers.destination1, buffers.source1, 4);
    transfer(buffers.destination2, buffers.source2, 4);
    mailbox[2] = buffers.destination1[0];
    mailbox[3] = buffers.destination1[1];
    mailbox[4] = buffers.destination1[2];
    mailbox[5] = buffers.destination1[3];
    mailbox[6] = buffers.destination2[0];
    mailbox[7] = buffers.destination2[1];
    mailbox[8] = buffers.destination2[2];
    mailbox[9] = buffers.destination2[3];
    mailbox[10] = buffers.source1GuardBefore;
    mailbox[11] = buffers.source1GuardAfter;
    mailbox[12] = buffers.source2GuardBefore;
    mailbox[13] = buffers.source2GuardAfter;
    mailbox[14] = buffers.destination1GuardBefore;
    mailbox[15] = buffers.destination1GuardAfter;
    mailbox[16] = buffers.destination2GuardBefore;
    mailbox[17] = buffers.destination2GuardAfter;
    mailbox[18] = completedTransfers;
    mailbox[1] = (1u << 19) - 1u;
    mailbox[0] = 0x444d4131u;
    for (;;) {}
}