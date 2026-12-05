#include "controller.h"

#include <stddef.h>

#define REG(address) (*(volatile uint32_t *)(uintptr_t)(address))
#define TIM(base, offset) REG((base) + (offset))

enum {
    RCC = 0x40021000, AFIO = 0x40010000, GPIOA = 0x40010800, GPIOB = 0x40010c00,
    TIM1 = 0x40012c00, TIM2 = 0x40000000, TIM3 = 0x40000400, TIM4 = 0x40000800,
    USART2 = 0x40004400, MAILBOX = 0x20003000, TIM1_CC_IRQ = 27,
    DT = 1000000 / CNC_CONTROL_HZ, PULSE_WIDTH = 20, DIR_SETUP = 20, DIR_HOLD = 10,
    LIMIT_TICKS = 10 * CNC_CONTROL_HZ, START_DELAY_US = 200000,
    MAIL_READY = 0x434e4301, MAIL_ARM = 0x434e43a5,
    MAIL_PRELOAD = 0x434e43b5, MAIL_STOP = 0x434e43ff,
    FAULT_SLOT = 1, FAULT_COMPARE = 2, FAULT_USART = 4, FAULT_QUEUE = 8, FAULT_LOCK = 16,
    FAULT_PRELOAD = 32, FAULT_ARM_TIMEOUT = 64
};

typedef struct {
    uint32_t command, state, faults, ticks;
    int32_t measured[CNC_CONTROL_AXES];
    uint32_t accepted, rejected;
    uint32_t limit;
    char program[192];
} cnc_mailbox;

static volatile cnc_mailbox *const mailbox = (volatile cnc_mailbox *)MAILBOX;
static cnc_controller controller;
static volatile uint32_t compare_fault;
static volatile uint8_t stage[CNC_CONTROL_AXES];
static volatile uint16_t falling[CNC_CONTROL_AXES];
static uint8_t previous_pulses;
static const uint32_t encoders[] = {TIM2, TIM3, TIM4};
static const uint32_t directions[] = {1u, 1u << 8, 1u << 9};

extern uint32_t _stack_top;
void Reset_Handler(void);
void TIM1_CC_Handler(void);

__attribute__((section(".isr_vector"), used))
const uintptr_t vectors[16 + TIM1_CC_IRQ + 1] = {
    [0] = (uintptr_t)&_stack_top, [1] = (uintptr_t)Reset_Handler,
    [16 + TIM1_CC_IRQ] = (uintptr_t)TIM1_CC_Handler
};

void *memset(void *destination, int value, size_t count) {
    unsigned char *cursor = destination;
    while (count--) *cursor++ = (unsigned char)value;
    return destination;
}

static void stop_outputs(void) {
    TIM(TIM1, 0x44) = 0;
    TIM(TIM1, 0x0c) = 0;
    TIM(TIM1, 0x20) = 0;
    REG(GPIOA + 0x10) = (0x730u << 16);
    REG(GPIOB + 0x10) = (0x301u << 16);
    REG(GPIOA + 4) = (REG(GPIOA + 4) & ~0xfffu) | 0x444u;
    REG(GPIOA) = (REG(GPIOA) & ~0xff0000u) | 0x440000u;
    REG(GPIOB) = (REG(GPIOB) & ~0xfu) | 4u;
    REG(GPIOB + 4) = (REG(GPIOB + 4) & ~0xffu) | 0x44u;
    REG(GPIOA) = (REG(GPIOA) & ~0xf00u) | 0x400u;
}

static void compare_mode(unsigned axis, uint32_t mode) {
    unsigned offset = axis < 2 ? 0x18u : 0x1cu;
    unsigned shift = (axis % 2) * 8 + 4;
    TIM(TIM1, offset) = (TIM(TIM1, offset) & ~(7u << shift)) | (mode << shift);
}

void TIM1_CC_Handler(void) {
    uint32_t pending = TIM(TIM1, 0x10) & TIM(TIM1, 0x0c) & 0x0eu;
    TIM(TIM1, 0x10) = ~pending;
    for (unsigned axis = 0; axis < CNC_CONTROL_AXES; ++axis) {
        uint32_t flag = 2u << axis;
        if (!(pending & flag)) continue;
        if (stage[axis] == 1) {
            uint16_t remaining = (uint16_t)(falling[axis] - TIM(TIM1, 0x24));
            if (remaining < 3 || remaining > PULSE_WIDTH) {
                TIM(TIM1, 0x44) = 0;
                TIM(TIM1, 0x0c) = 0;
                compare_fault = FAULT_COMPARE;
                return;
            }
            TIM(TIM1, 0x34 + 4 * axis) = falling[axis];
            stage[axis] = 2;
        } else {
            compare_mode(axis, 4);
            TIM(TIM1, 0x0c) &= ~flag;
            stage[axis] = 0;
        }
    }
}

static bool schedule(cnc_action action) {
    if (TIM(TIM1, 0x0c) || compare_fault) return false;
    uint32_t set = 0, clear = 0;
    uint16_t now = (uint16_t)TIM(TIM1, 0x24);
    for (unsigned axis = 0; axis < CNC_CONTROL_AXES; ++axis) {
        if (!(action.step & (1u << axis))) continue;
        if (stage[axis] || ((previous_pulses & (1u << axis)) &&
                   (uint16_t)(now - falling[axis]) < DIR_HOLD)) return false;
        if (action.forward & (1u << axis)) set |= directions[axis];
        else clear |= directions[axis];
    }
    REG(GPIOA + 0x10) = (action.error ? 0x10u : 0x100000u) |
                       (action.correction ? 0x20u : 0x200000u);
    REG(GPIOB + 0x10) = set | (clear << 16);
    uint16_t rise = (uint16_t)(TIM(TIM1, 0x24) + DIR_SETUP);
    uint32_t enable = (uint32_t)action.step << 1;
    for (unsigned axis = 0; axis < CNC_CONTROL_AXES; ++axis) {
        if (!(action.step & (1u << axis))) continue;
        TIM(TIM1, 0x34 + 4 * axis) = rise;
        falling[axis] = (uint16_t)(rise + PULSE_WIDTH);
        stage[axis] = 1;
        compare_mode(axis, 3);
    }
    uint16_t lead = (uint16_t)(rise - TIM(TIM1, 0x24));
    if (enable && (lead < 3 || lead > DIR_SETUP)) return false;
    TIM(TIM1, 0x10) = ~enable;
    TIM(TIM1, 0x0c) = enable;
    previous_pulses = action.step;
    return true;
}

static bool lock_inputs(uint32_t port, uint32_t mask) {
    REG(port + 0x18) = mask | 0x10000u;
    REG(port + 0x18) = mask;
    REG(port + 0x18) = mask | 0x10000u;
    (void)REG(port + 0x18);
    return (REG(port + 0x18) & 0x1ffffu) == (mask | 0x10000u);
}

static bool initialize_io(void) {
    REG(RCC) |= 1u;
    while (!(REG(RCC) & 2u)) {}
    REG(RCC + 4) &= ~3u;
    while (REG(RCC + 4) & 12u) {}
    REG(RCC) &= ~(1u << 24);
    while (REG(RCC) & (1u << 25)) {}
    REG(RCC + 4) = (14u << 18) | (4u << 8);
    REG(RCC) |= 1u << 24;
    while (!(REG(RCC) & (1u << 25))) {}
    REG(RCC + 4) |= 2u;
    while ((REG(RCC + 4) & 12u) != 8u) {}
    REG(RCC + 0x18) |= 0x805u | 8u;
    REG(RCC + 0x1c) |= 0x20007u;
    REG(RCC + 0x0c) |= 0x800u;
    REG(RCC + 0x0c) &= ~0x800u;
    REG(RCC + 0x10) |= 0x20007u;
    REG(RCC + 0x10) &= ~0x20007u;
    REG(AFIO + 4) = 2u << 24;
    REG(GPIOA) = 0x44224a44u;
    REG(GPIOB) = (REG(GPIOB) & ~0xff00000fu) | 0x44000002u;
    if (!lock_inputs(GPIOA, 0xcbu) || !lock_inputs(GPIOB, 0xc0u)) return false;
    REG(GPIOA + 0x10) = 0x730u << 16;
    REG(GPIOB + 0x10) = 0x301u << 16;
    REG(GPIOB + 4) = (REG(GPIOB + 4) & ~0xffu) | 0x22u;
    for (unsigned axis = 0; axis < CNC_CONTROL_AXES; ++axis) {
        uint32_t base = encoders[axis];
        TIM(base, 0x18) = 0x101u;
        TIM(base, 0x20) = 0x11u;
        TIM(base, 0x08) = 3;
        TIM(base, 0x2c) = 0xffffu;
        TIM(base, 0x14) = 1;
        TIM(base, 0x00) = 1;
    }
    TIM(TIM1, 0x28) = 63;
    TIM(TIM1, 0x2c) = 0xffffu;
    TIM(TIM1, 0x18) = 0x4040u;
    TIM(TIM1, 0x1c) = 0x40u;
    TIM(TIM1, 0x14) = 1;
    TIM(TIM1, 0x20) = 0x111u;
    TIM(TIM1, 0x44) = 0x8400u;
    REG(GPIOA + 4) = (REG(GPIOA + 4) & ~0xfffu) | 0xaaau;
    REG(USART2 + 8) = 278;
    REG(USART2 + 0x0c) = 0x200cu;
    REG(0xe000e280u) = 1u << TIM1_CC_IRQ;
    REG(0xe000e100u) = 1u << TIM1_CC_IRQ;
    TIM(TIM1, 0x00) = 1;
    return true;
}

static uint32_t ingest(char byte, char line[64], unsigned *length, bool *discard, char *reply) {
    if (byte != '\n') {
        if (*length >= 63 || !byte) *discard = true;
        else if (!*discard) line[(*length)++] = byte;
        return 0;
    }
    line[*length] = '\0';
    cnc_line_status result = *discard ? CNC_LINE_INVALID : cnc_controller_line(&controller, line);
    *length = 0;
    *discard = false;
    *reply = result == CNC_LINE_OK ? 'K' : result == CNC_LINE_EMPTY ? '.' : result == CNC_LINE_FULL ? 'Q' : 'E';
    if (result == CNC_LINE_OK) ++mailbox->accepted;
    if (result >= CNC_LINE_INVALID) ++mailbox->rejected;
    return result == CNC_LINE_FULL ? FAULT_QUEUE : 0;
}

void Reset_Handler(void) {
    __asm volatile("cpsid i" ::: "memory");
    REG(0xe000ed08u) = (uintptr_t)vectors;
    __asm volatile("dsb\nisb" ::: "memory");
    cnc_controller_init(&controller);
    compare_fault = 0;
    previous_pulses = 0;
    for (unsigned axis = 0; axis < CNC_CONTROL_AXES; ++axis) stage[axis] = falling[axis] = 0;
    mailbox->faults = mailbox->ticks = mailbox->accepted = mailbox->rejected = 0;
    for (unsigned axis = 0; axis < CNC_CONTROL_AXES; ++axis) mailbox->measured[axis] = 0;
    mailbox->command = 0;
    mailbox->state = MAIL_READY;
    while (mailbox->command != MAIL_ARM) {}
    char line[64], reply = 0;
    unsigned length = 0;
    bool discard = false;
    for (unsigned index = 0; index < sizeof mailbox->program; ++index) {
        char byte = mailbox->program[index];
        if (!byte) break;
        if (ingest(byte, line, &length, &discard, &reply)) break;
        if (index == sizeof mailbox->program - 1) discard = true;
    }
    if (length || discard || mailbox->rejected) {
        mailbox->faults = FAULT_PRELOAD;
        mailbox->state = MAIL_STOP;
        for (;;) {}
    }
    if (!initialize_io()) {
        stop_outputs();
        mailbox->faults = FAULT_LOCK;
        mailbox->state = MAIL_STOP;
        for (;;) {}
    }
    mailbox->command = 0;
    mailbox->state = MAIL_PRELOAD;
    uint32_t waited = 0;
    uint16_t last = (uint16_t)TIM(TIM1, 0x24);
    while (mailbox->command != MAIL_ARM && mailbox->command != MAIL_STOP && waited < 10000000u) {
        uint16_t now = (uint16_t)TIM(TIM1, 0x24);
        waited += (uint16_t)(now - last);
        last = now;
    }
    if (mailbox->command != MAIL_ARM) {
        stop_outputs();
        if (waited >= 10000000u) mailbox->faults = FAULT_ARM_TIMEOUT;
        mailbox->state = MAIL_STOP;
        for (;;) {}
    }
    uint32_t limit = mailbox->limit;
    if (!limit || limit > LIMIT_TICKS) limit = LIMIT_TICKS;
    waited = 0;
    while (waited < START_DELAY_US && mailbox->command != MAIL_STOP) {
        uint16_t now = (uint16_t)TIM(TIM1, 0x24);
        waited += (uint16_t)(now - last);
        last = now;
    }
    __asm volatile("cpsie i" ::: "memory");
    mailbox->state = MAIL_ARM;
    uint16_t previous[CNC_CONTROL_AXES] = {0};
    int32_t measured[CNC_CONTROL_AXES] = {0};
    last = (uint16_t)TIM(TIM1, 0x24);
    reply = 0;
    while (mailbox->ticks < limit && mailbox->command != MAIL_STOP && !compare_fault && !mailbox->faults) {
        uint16_t now = (uint16_t)TIM(TIM1, 0x24);
        if ((uint16_t)(now - last) >= DT) {
            if ((uint16_t)(now - last) >= 2 * DT) { mailbox->faults = FAULT_SLOT; break; }
            last = (uint16_t)(last + DT);
            for (unsigned axis = 0; axis < CNC_CONTROL_AXES; ++axis) {
                uint16_t current = (uint16_t)TIM(encoders[axis], 0x24);
                uint16_t delta = (uint16_t)(current - previous[axis]);
                measured[axis] += delta <= 32767 ? delta : (int32_t)delta - 65536;
                previous[axis] = current;
                mailbox->measured[axis] = measured[axis];
            }
            if (!schedule(cnc_controller_tick(&controller, measured))) { mailbox->faults = FAULT_COMPARE; break; }
            ++mailbox->ticks;
        }
        uint32_t status = REG(USART2);
        if (status & 0x0fu) { mailbox->faults = FAULT_USART; break; }
        if (reply && (status & 0x80u)) { REG(USART2 + 4) = (uint8_t)reply; reply = 0; }
        if (status & 0x20u) {
            if (reply) { mailbox->faults = FAULT_USART; break; }
            mailbox->faults = ingest((char)REG(USART2 + 4), line, &length, &discard, &reply);
        }
    }
    __asm volatile("cpsid i" ::: "memory");
    stop_outputs();
    mailbox->faults |= compare_fault;
    mailbox->state = MAIL_STOP;
    for (;;) {}
}