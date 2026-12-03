typedef unsigned int uint32_t;
_Static_assert(sizeof(uint32_t) == 4, "Expected 32-bit registers");

#define REGISTER(address) (*(volatile uint32_t *)(address))
#define UINT32_C(value) value##u

__attribute__((section(".mailbox"), used)) volatile uint32_t mailbox[6];

int main(void) {
    REGISTER(0x40021018u) |= (1u << 2) | (1u << 3);
    (void)REGISTER(0x40021018u);
    REGISTER(0x40010800u) = UINT32_C(0x44444444);
    REGISTER(0x40010804u) = (REGISTER(0x40010804u) & ~UINT32_C(0x00000fff)) | UINT32_C(0x00000444);
    REGISTER(0x40010c00u) = (REGISTER(0x40010c00u) & ~UINT32_C(0xff00000f)) | UINT32_C(0x44000004);
    REGISTER(0x40010c04u) = (REGISTER(0x40010c04u) & ~UINT32_C(0x000000ff)) | UINT32_C(0x00000044);

    for (unsigned index = 0; index < 6; ++index) mailbox[index] = 0;
    mailbox[1] = 1;
    __asm__ volatile("dmb" ::: "memory");
    mailbox[0] = UINT32_C(0x4350504f);
    for (;;) {
        uint32_t request = mailbox[2];
        if (request != mailbox[3]) {
            mailbox[4] = REGISTER(0x40010808u);
            mailbox[5] = REGISTER(0x40010c08u);
            __asm__ volatile("dmb" ::: "memory");
            mailbox[3] = request;
        }
    }
}