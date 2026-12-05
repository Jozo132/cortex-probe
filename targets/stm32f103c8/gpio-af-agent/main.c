#include "agent.h"

#define REG32(addr) (*(volatile uint32_t *)(addr))

enum {
    RCC_BASE   = 0x40021000u,
    AFIO_BASE  = 0x40010000u,
    EXTI_BASE  = 0x40010400u,
    GPIOA_BASE = 0x40010800u,
    GPIOB_BASE = 0x40010C00u,
    ADC1_BASE  = 0x40012400u,
    TIM1_BASE  = 0x40012C00u,
    SPI1_BASE  = 0x40013000u,
    USART1_BASE = 0x40013800u,
    TIM2_BASE  = 0x40000000u,
    TIM3_BASE  = 0x40000400u,
    TIM4_BASE  = 0x40000800u,
    USART2_BASE = 0x40004400u,
    I2C1_BASE  = 0x40005400u,
    DMA1_BASE  = 0x40020000u,
    TICKS_PER_US = 8u
};

#define DEMCR_ADDR 0xE000EDFCu
#define DWT_CTRL   0xE0001000u
#define DWT_CYCCNT 0xE0001004u

/* Allowed Profile A HIL pin masks: PA0..PA10 (0x07ff), PB0 and PB6..PB9 (0x03c1).
 * Never touch PA13/PA14/PA15/PB3 (debug/JTAG pins). */
enum {
    ALLOWED_PA_MASK = 0x07ffu,
    ALLOWED_PB_MASK = 0x03c1u,
    GPIO_LCKK = 1u << 16
};

extern uint32_t _agent_stack_top;

void *memset(void *dst, int val, unsigned long n) {
    uint8_t *p = dst;
    while (n--) *p++ = (uint8_t)val;
    return dst;
}

static uint32_t fnv1a_words(const uint32_t *words, uint32_t count) {
    uint32_t h = 2166136261u;
    for (uint32_t i = 0; i < count; ++i) {
        uint32_t w = words[i];
        for (uint32_t b = 0; b < 4u; ++b) {
            h ^= (w >> (b * 8u)) & 0xffu;
            h *= 16777619u;
        }
    }
    return h;
}

static inline uint32_t cycles(void) {
    return REG32(DWT_CYCCNT);
}

static void delay_us(uint32_t us) {
    if (!us) return;
    uint32_t start = cycles();
    uint32_t wait = us * TICKS_PER_US;
    while ((cycles() - start) < wait) { }
}

static void channel_to_port_pin(uint32_t ch, uint32_t *port_base, uint32_t *pin) {
    if (ch <= 10u) {
        *port_base = GPIOA_BASE;
        *pin = ch;
    } else if (ch <= 14u) {
        *port_base = GPIOB_BASE;
        *pin = ch - 5u; /* D11..D14 -> PB6..PB9 */
    } else {
        *port_base = GPIOB_BASE;
        *pin = 0u; /* D15 -> PB0 */
    }
}

static uint32_t hil_mask_to_pa(uint32_t mask) { return mask & 0x07ffu; }
static uint32_t hil_mask_to_pb(uint32_t mask) {
    return ((mask >> 5u) & 0x03c0u) | ((mask >> 15u) & 1u);
}

static uint32_t ports_to_hil(uint32_t pa, uint32_t pb) {
    return (pa & 0x07ffu) | ((pb & 0x03c0u) << 5u) | ((pb & 1u) << 15u);
}

static void set_pin_cfg(uint32_t port_base, uint32_t pin, uint32_t cnf_mode) {
    uint32_t reg_addr = port_base + (pin < 8u ? 0u : 4u);
    uint32_t shift = (pin & 7u) * 4u;
    uint32_t val = REG32(reg_addr);
    val = (val & ~(0xfu << shift)) | ((cnf_mode & 0xfu) << shift);
    REG32(reg_addr) = val;
}

static void set_mask_cfg(uint32_t mask, uint32_t cnf_mode) {
    for (uint32_t ch = 0; ch < 16u; ++ch) {
        if (!(mask & (1u << ch))) continue;
        uint32_t port_base, pin;
        channel_to_port_pin(ch, &port_base, &pin);
        set_pin_cfg(port_base, pin, cnf_mode);
    }
}

static uint32_t read_hil_idr(void) {
    return ports_to_hil(REG32(GPIOA_BASE + 0x08u), REG32(GPIOB_BASE + 0x08u));
}

static uint32_t read_hil_odr(void) {
    return ports_to_hil(REG32(GPIOA_BASE + 0x0cu), REG32(GPIOB_BASE + 0x0cu));
}

static void write_hil_odr(uint32_t mask, uint32_t value) {
    uint32_t pa_m = hil_mask_to_pa(mask), pa_v = hil_mask_to_pa(value);
    uint32_t pb_m = hil_mask_to_pb(mask), pb_v = hil_mask_to_pb(value);
    if (pa_m) REG32(GPIOA_BASE + 0x10u) = (pa_v & pa_m) | ((pa_m & ~pa_v) << 16u);
    if (pb_m) REG32(GPIOB_BASE + 0x10u) = (pb_v & pb_m) | ((pb_m & ~pb_v) << 16u);
}

static int lock_port_pins(uint32_t port_base, uint32_t pin_mask) {
    REG32(port_base + 0x18u) = GPIO_LCKK | pin_mask;
    REG32(port_base + 0x18u) = pin_mask;
    REG32(port_base + 0x18u) = GPIO_LCKK | pin_mask;
    (void)REG32(port_base + 0x18u);
    return (REG32(port_base + 0x18u) & (GPIO_LCKK | pin_mask)) == (GPIO_LCKK | pin_mask);
}

static int gpio_is_locked(void) {
    return ((REG32(GPIOA_BASE + 0x18u) | REG32(GPIOB_BASE + 0x18u)) & GPIO_LCKK) != 0u;
}

static void restore_hil_floating(uint32_t mask) {
    if (!gpio_is_locked()) {
        set_mask_cfg(mask, 0x4u);
        write_hil_odr(mask, 0u);
    }
}

static uint32_t tim_base(uint32_t timer) {
    switch (timer) {
        case 1u: return TIM1_BASE;
        case 2u: return TIM2_BASE;
        case 3u: return TIM3_BASE;
        case 4u: return TIM4_BASE;
        default: return 0u;
    }
}

static int tim_pin_for(uint32_t timer, uint32_t ch, uint32_t comp, uint32_t remap,
                       uint32_t *port_base, uint32_t *pin, uint32_t *hil_ch) {
    if (timer == 1u) {
        if (!comp) {
            if (ch == 1u) { *port_base = GPIOA_BASE; *pin = 8u; *hil_ch = 8u; return 1; }
            if (ch == 2u) { *port_base = GPIOA_BASE; *pin = 9u; *hil_ch = 9u; return 1; }
            if (ch == 3u) { *port_base = GPIOA_BASE; *pin = 10u; *hil_ch = 10u; return 1; }
        } else if (remap == 1u) {
            if (ch == 1u) { *port_base = GPIOA_BASE; *pin = 7u; *hil_ch = 7u; return 1; }
            if (ch == 2u) { *port_base = GPIOB_BASE; *pin = 0u; *hil_ch = 15u; return 1; }
        }
        return 0;
    }
    if (timer == 2u && !comp && remap == 0u && ch >= 1u && ch <= 4u) {
        *port_base = GPIOA_BASE; *pin = ch - 1u; *hil_ch = ch - 1u; return 1;
    }
    if (timer == 3u && !comp && remap == 0u) {
        if (ch == 1u) { *port_base = GPIOA_BASE; *pin = 6u; *hil_ch = 6u; return 1; }
        if (ch == 2u) { *port_base = GPIOA_BASE; *pin = 7u; *hil_ch = 7u; return 1; }
        if (ch == 3u) { *port_base = GPIOB_BASE; *pin = 0u; *hil_ch = 15u; return 1; }
        return 0;
    }
    if (timer == 4u && !comp && remap == 0u && ch >= 1u && ch <= 4u) {
        *port_base = GPIOB_BASE; *pin = 5u + ch; *hil_ch = 10u + ch; return 1;
    }
    return 0;
}

static void exec_gpio_mode(const gaf_case_t *c, gaf_result_t *r) {
    uint32_t mask = c->route & 0xffffu;
    uint32_t cnf_mode = c->p0 & 0xfu;
    uint32_t odr_val = c->p1 & 0xffffu;
    uint32_t flags = c->p2;
    uint32_t hold_us = c->p3;
    if (!mask || hold_us > 20000u) { r->status = GAF_STATUS_INVALID; return; }
    if ((cnf_mode & 3u) != 0u && gpio_is_locked()) { r->status = GAF_STATUS_LOCKED; return; }

    /* Preload ODR before switching mode (especially for input PU/PD and output PP/OD) */
    if ((flags & 8u) && !gpio_is_locked()) {
        /* Briefly discharge RP2350 A2 bus-hold latch before measuring weak STM32 pull-down */
        write_hil_odr(mask, 0u);
        set_mask_cfg(mask, 0x2u);
        delay_us(2u);
    }
    write_hil_odr(mask, odr_val);
    if (!gpio_is_locked()) set_mask_cfg(mask, cnf_mode);

    if (flags & 1u) {
        /* Also exercise BRR / BSRR atomic set-reset on PA/PB */
        uint32_t pa_m = hil_mask_to_pa(mask), pb_m = hil_mask_to_pb(mask);
        if (pa_m) {
            REG32(GPIOA_BASE + 0x14u) = pa_m;
            REG32(GPIOA_BASE + 0x10u) = hil_mask_to_pa(odr_val) & pa_m;
        }
        if (pb_m) {
            REG32(GPIOB_BASE + 0x14u) = pb_m;
            REG32(GPIOB_BASE + 0x10u) = hil_mask_to_pb(odr_val) & pb_m;
        }
    }

    if (hold_us) delay_us(hold_us / 2u);
    r->val0 = read_hil_idr() & mask;
    /* Report CRL/CRH nibble of lowest set channel */
    uint32_t first_ch = 0u;
    while (first_ch < 16u && !(mask & (1u << first_ch))) ++first_ch;
    uint32_t pb_addr, pin;
    channel_to_port_pin(first_ch, &pb_addr, &pin);
    r->val1 = (REG32(pb_addr + (pin < 8u ? 0u : 4u)) >> ((pin & 7u) * 4u)) & 0xfu;
    r->val2 = read_hil_odr() & mask;
    if (hold_us) delay_us(hold_us - hold_us / 2u);

    if (flags & 2u) {
        /* Wait for external stimulus while keeping configured mode */
    }
    if (!(flags & 4u)) restore_hil_floating(mask);
    r->val3 = read_hil_idr() & mask;
    r->flags = gpio_is_locked() ? 1u : 0u;
    r->status = GAF_STATUS_OK;
}

static void exec_gpio_lock(const gaf_case_t *c, gaf_result_t *r) {
    uint32_t action = c->p0;
    uint32_t mask = c->route & 0xffffu;
    if (action == 1u) {
        if (gpio_is_locked()) { r->status = GAF_STATUS_LOCKED; return; }
        set_mask_cfg(0xffffu, 0x4u);
        write_hil_odr(0xffffu, 0u);
        if (!lock_port_pins(GPIOA_BASE, ALLOWED_PA_MASK) || !lock_port_pins(GPIOB_BASE, ALLOWED_PB_MASK)) {
            r->status = GAF_STATUS_INVALID;
            return;
        }
    } else if (action == 2u) {
        if (gpio_is_locked()) { r->status = GAF_STATUS_LOCKED; return; }
        /* Analog on ADC channels PA0..PA7 (D0..D7) and PB0 (D15), floating on others */
        set_mask_cfg(0xffffu, 0x4u);
        set_mask_cfg(0x80ffu, 0x0u);
        write_hil_odr(0xffffu, 0u);
        if (!lock_port_pins(GPIOA_BASE, ALLOWED_PA_MASK) || !lock_port_pins(GPIOB_BASE, ALLOWED_PB_MASK)) {
            r->status = GAF_STATUS_INVALID;
            return;
        }
    } else if (action == 3u) {
        if (gpio_is_locked()) { r->status = GAF_STATUS_LOCKED; return; }
        set_mask_cfg(0xffffu, 0x4u);
        write_hil_odr(0xffffu, mask);
        set_mask_cfg(mask, 0x8u);
        if (!lock_port_pins(GPIOA_BASE, ALLOWED_PA_MASK) || !lock_port_pins(GPIOB_BASE, ALLOWED_PB_MASK)) {
            r->status = GAF_STATUS_INVALID;
            return;
        }
    }
    /* Probe lock rejection: attempt to write output mode 0x2 to PA0 and PB0 */
    uint32_t before_a = REG32(GPIOA_BASE + 0x00u);
    uint32_t before_b = REG32(GPIOB_BASE + 0x00u);
    REG32(GPIOA_BASE + 0x00u) = (before_a & ~0xfu) | 0x2u;
    REG32(GPIOB_BASE + 0x00u) = (before_b & ~0xfu) | 0x2u;
    uint32_t after_a = REG32(GPIOA_BASE + 0x00u);
    uint32_t after_b = REG32(GPIOB_BASE + 0x00u);
    /* Restore if unlocked */
    if (!gpio_is_locked()) {
        REG32(GPIOA_BASE + 0x00u) = before_a;
        REG32(GPIOB_BASE + 0x00u) = before_b;
    }
    r->val0 = REG32(GPIOA_BASE + 0x18u);
    r->val1 = REG32(GPIOB_BASE + 0x18u);
    r->val2 = after_a & 0xfu;
    r->val3 = after_b & 0xfu;
    r->flags = ((after_a == before_a) ? 1u : 0u) | ((after_b == before_b) ? 2u : 0u);
    r->status = GAF_STATUS_OK;
}

static void exec_exti_route(const gaf_case_t *c, gaf_result_t *r) {
    uint32_t line = c->route & 0xfu;
    uint32_t port = c->p0 & 1u;
    uint32_t trig = c->p1 & 7u; /* 1=rise, 2=fall, 3=both, 4=SWIER */
    uint32_t flags = c->p2;
    uint32_t window_us = c->p3;
    if (line > 10u || window_us > 20000u) { r->status = GAF_STATUS_INVALID; return; }

    uint32_t apb2_saved = REG32(RCC_BASE + 0x18u);
    REG32(RCC_BASE + 0x18u) = apb2_saved | 1u; /* AFIOEN */

    uint32_t exticr_addr = AFIO_BASE + 0x08u + 4u * (line / 4u);
    uint32_t shift = (line & 3u) * 4u;
    uint32_t saved_exticr = REG32(exticr_addr);
    REG32(exticr_addr) = (saved_exticr & ~(0xfu << shift)) | (port << shift);

    uint32_t bit = 1u << line;
    REG32(EXTI_BASE + 0x00u) &= ~bit;
    REG32(EXTI_BASE + 0x08u) = (REG32(EXTI_BASE + 0x08u) & ~bit) | ((trig & 1u) ? bit : 0u);
    REG32(EXTI_BASE + 0x0cu) = (REG32(EXTI_BASE + 0x0cu) & ~bit) | ((trig & 2u) ? bit : 0u);
    REG32(EXTI_BASE + 0x14u) = bit; /* clear PR */
    if (flags & 1u) REG32(EXTI_BASE + 0x00u) |= bit;

    uint32_t edge_count = 0u, pr_seen = 0u;
    if (trig == 4u) {
        REG32(EXTI_BASE + 0x10u) = bit; /* SWIER */
        delay_us(2u);
        pr_seen = REG32(EXTI_BASE + 0x14u) & bit;
        if (pr_seen) ++edge_count;
        REG32(EXTI_BASE + 0x14u) = bit;
    } else {
        uint32_t start = cycles();
        uint32_t limit = window_us * TICKS_PER_US;
        while ((cycles() - start) < limit) {
            uint32_t pr = REG32(EXTI_BASE + 0x14u) & bit;
            if (pr) {
                pr_seen |= pr;
                ++edge_count;
                REG32(EXTI_BASE + 0x14u) = bit;
            }
        }
    }
    uint32_t pr_after = REG32(EXTI_BASE + 0x14u) & bit;
    REG32(EXTI_BASE + 0x00u) &= ~bit;
    REG32(EXTI_BASE + 0x08u) &= ~bit;
    REG32(EXTI_BASE + 0x0cu) &= ~bit;
    REG32(EXTI_BASE + 0x14u) = bit;
    REG32(exticr_addr) = saved_exticr;
    REG32(RCC_BASE + 0x18u) = apb2_saved;

    r->flags = pr_seen;
    r->val0 = edge_count;
    r->val1 = pr_seen ? 1u : 0u;
    r->val2 = pr_after;
    r->val3 = REG32((port ? GPIOB_BASE : GPIOA_BASE) + 0x08u) & bit;
    r->status = GAF_STATUS_OK;
}

static void exec_tim_oc(const gaf_case_t *c, gaf_result_t *r) {
    uint32_t timer = c->route & 0xfu;
    uint32_t ch = (c->route >> 4u) & 0xfu;
    uint32_t comp = (c->route >> 8u) & 1u;
    uint32_t remap = (c->route >> 12u) & 3u;
    uint32_t psc = (c->p0 >> 16u) & 0xffffu;
    uint32_t arr = c->p0 & 0xffffu;
    uint32_t ccr = (c->p1 >> 16u) & 0xffffu;
    uint32_t ocm = (c->p1 >> 8u) & 7u;
    uint32_t pol = (c->p1 >> 4u) & 1u;
    uint32_t flags = c->p1 & 0xfu;
    uint32_t hold_us = c->p2;

    uint32_t base = tim_base(timer);
    uint32_t port_base = 0u, pin = 0u, hil_ch = 0u;
    if (!base || !tim_pin_for(timer, ch, comp, remap, &port_base, &pin, &hil_ch) || hold_us > 20000u) {
        r->status = GAF_STATUS_INVALID;
        return;
    }
    if (gpio_is_locked() && !(flags & 4u)) { r->status = GAF_STATUS_LOCKED; return; }

    uint32_t apb1_saved = REG32(RCC_BASE + 0x1cu);
    uint32_t apb2_saved = REG32(RCC_BASE + 0x18u);
    REG32(RCC_BASE + 0x18u) = apb2_saved | 1u | (timer == 1u ? (1u << 11u) : 0u);
    if (timer >= 2u) REG32(RCC_BASE + 0x1cu) = apb1_saved | (1u << (timer - 2u));

    uint32_t mapr_saved = REG32(AFIO_BASE + 0x04u) & 0x00ffffffu;
    if (timer == 1u && remap == 1u) {
        REG32(AFIO_BASE + 0x04u) = (mapr_saved & ~(3u << 6u)) | (1u << 6u);
    }
    /* Clear CCMR before CCR so CCxS=00 output mode */
    REG32(base + 0x00u) = 0u;
    REG32(base + 0x20u) = 0u;
    REG32(base + 0x18u) = 0u;
    REG32(base + 0x1cu) = 0u;
    REG32(base + 0x28u) = psc;
    REG32(base + 0x2cu) = arr;
    REG32(base + 0x34u + (ch - 1u) * 4u) = ccr;

    uint32_t ccmr_off = ch <= 2u ? 0x18u : 0x1cu;
    uint32_t ccmr_shift = ((ch - 1u) & 1u) * 8u;
    REG32(base + 0x1cu) = 0u;
    REG32(base + ccmr_off) = ((ocm << 4u) | (1u << 3u)) << ccmr_shift;

    uint32_t ccer_shift = (ch - 1u) * 4u;
    uint32_t ccer_val = comp ? ((1u << 2u) | (pol << 3u)) : (1u | (pol << 1u));
    if (comp) ccer_val |= 1u; /* also enable main channel for complementary pair */
    REG32(base + 0x20u) = ccer_val << ccer_shift;

    if (timer == 1u) {
        uint32_t bdtr = (flags & 1u) ? (1u << 15u) : 0u; /* MOE */
        if (flags & 2u) bdtr |= 0x20u; /* deadtime */
        if (flags & 4u) bdtr |= (1u << 12u) | (1u << 13u); /* BKE + BKP (active high break on PA6) */
        REG32(base + 0x44u) = bdtr;
    }

    REG32(base + 0x14u) = 1u; /* EGR.UG */
    REG32(base + 0x10u) = 0u; /* clear SR */

    if (!gpio_is_locked()) set_pin_cfg(port_base, pin, 0xau); /* AF PP 2MHz */
    REG32(base + 0x00u) = 0x81u; /* ARPE | CEN */

    delay_us(hold_us / 2u);
    uint32_t idr_mid = (REG32(port_base + 0x08u) >> pin) & 1u;
    delay_us(hold_us - hold_us / 2u);

    uint32_t sr = REG32(base + 0x10u);
    uint32_t cnt_end = REG32(base + 0x24u);
    uint32_t bdtr_end = timer == 1u ? REG32(base + 0x44u) : 0u;
    uint32_t ccr_rd = REG32(base + 0x34u + (ch - 1u) * 4u);

    REG32(base + 0x00u) = 0u;
    REG32(base + 0x20u) = 0u;
    if (timer == 1u) REG32(base + 0x44u) = 0u;
    if (!gpio_is_locked()) set_pin_cfg(port_base, pin, 0x4u);
    REG32(AFIO_BASE + 0x04u) = mapr_saved;
    REG32(RCC_BASE + 0x1cu) = apb1_saved;
    REG32(RCC_BASE + 0x18u) = apb2_saved;

    r->flags = sr;
    r->val0 = cnt_end;
    r->val1 = bdtr_end;
    r->val2 = idr_mid;
    r->val3 = ccr_rd;
    r->status = GAF_STATUS_OK;
}

static void exec_tim_ic_etr(const gaf_case_t *c, gaf_result_t *r) {
    uint32_t timer = c->route & 0xfu;
    uint32_t ch = (c->route >> 4u) & 0xfu;
    uint32_t etr_mode = (c->route >> 8u) & 1u;
    uint32_t psc = (c->p0 >> 16u) & 0xffffu;
    uint32_t arr = c->p0 & 0xffffu;
    uint32_t pol = c->p1 & 1u;
    uint32_t window_us = c->p2;

    uint32_t base = tim_base(timer);
    uint32_t port_base = 0u, pin = 0u, hil_ch = 0u;
    if (!base || !tim_pin_for(timer, ch, 0u, 0u, &port_base, &pin, &hil_ch) || window_us > 20000u) {
        r->status = GAF_STATUS_INVALID;
        return;
    }

    uint32_t apb1_saved = REG32(RCC_BASE + 0x1cu);
    uint32_t apb2_saved = REG32(RCC_BASE + 0x18u);
    if (timer == 1u) REG32(RCC_BASE + 0x18u) = apb2_saved | (1u << 11u);
    else REG32(RCC_BASE + 0x1cu) = apb1_saved | (1u << (timer - 2u));

    REG32(base + 0x00u) = 0u;
    REG32(base + 0x08u) = 0u; /* SMCR */
    REG32(base + 0x18u) = 0u;
    REG32(base + 0x1cu) = 0u;
    REG32(base + 0x20u) = 0u;
    REG32(base + 0x28u) = psc;
    REG32(base + 0x2cu) = arr ? arr : 0xffffu;
    REG32(base + 0x14u) = 1u; /* UG */
    REG32(base + 0x10u) = 0u;

    if (etr_mode) {
        /* External clock mode 2 on TIM2_ETR (PA0) */
        REG32(base + 0x08u) = (1u << 14u) | (pol << 15u); /* ECE | ETP */
        REG32(base + 0x00u) = 1u; /* CEN */
        delay_us(window_us);
        uint32_t cnt = REG32(base + 0x24u);
        uint32_t sr = REG32(base + 0x10u);
        REG32(base + 0x00u) = 0u;
        REG32(base + 0x08u) = 0u;
        REG32(RCC_BASE + 0x1cu) = apb1_saved;
        REG32(RCC_BASE + 0x18u) = apb2_saved;
        r->flags = sr;
        r->val0 = cnt;
        r->val1 = 0u;
        r->val2 = 0u;
        r->val3 = cnt;
        r->status = GAF_STATUS_OK;
        return;
    }

    uint32_t ccmr_off = ch <= 2u ? 0x18u : 0x1cu;
    uint32_t ccmr_shift = ((ch - 1u) & 1u) * 8u;
    REG32(base + ccmr_off) = 1u << ccmr_shift; /* CCxS = 01 (TIx) */
    uint32_t ccer_shift = (ch - 1u) * 4u;
    REG32(base + 0x20u) = (1u | (pol << 1u)) << ccer_shift;
    REG32(base + 0x00u) = 1u; /* CEN */

    uint32_t cc_flag = 1u << ch;
    uint32_t caps[4] = {0u, 0u, 0u, 0u};
    uint32_t cap_count = 0u, sr_seen = 0u;
    uint32_t start = cycles();
    uint32_t limit = window_us * TICKS_PER_US;
    while ((cycles() - start) < limit) {
        uint32_t sr = REG32(base + 0x10u);
        if (sr & cc_flag) {
            sr_seen |= sr;
            uint32_t ccr = REG32(base + 0x34u + (ch - 1u) * 4u);
            if (cap_count < 4u) caps[cap_count] = ccr;
            ++cap_count;
            REG32(base + 0x10u) = ~cc_flag;
        }
    }

    REG32(base + 0x00u) = 0u;
    REG32(base + 0x20u) = 0u;
    REG32(RCC_BASE + 0x1cu) = apb1_saved;
    REG32(RCC_BASE + 0x18u) = apb2_saved;

    r->flags = sr_seen;
    r->val0 = cap_count;
    r->val1 = caps[0];
    r->val2 = caps[1];
    r->val3 = cap_count >= 2u ? ((caps[1] - caps[0]) & 0xffffu) : 0u;
    r->status = GAF_STATUS_OK;
}

static void exec_usart_tx_ck(const gaf_case_t *c, gaf_result_t *r) {
    uint32_t usart = c->route & 0xfu;
    uint32_t remap = (c->route >> 4u) & 1u;
    uint32_t clken = (c->route >> 8u) & 1u;
    uint32_t ctse = (c->route >> 12u) & 1u;
    uint32_t brr = c->p0 & 0xffffu;
    uint32_t cr1_fmt = c->p1 & 0xffffu;
    uint32_t cr2_cfg = (c->p1 >> 16u) & 0xffffu;
    uint32_t tx_word = c->p2 & 0x1ffu;
    uint32_t timeout_us = c->p3 ? c->p3 : 10000u;

    if ((usart != 1u && usart != 2u) || (usart == 2u && remap) || timeout_us > 20000u) {
        r->status = GAF_STATUS_INVALID;
        return;
    }
    if (gpio_is_locked()) { r->status = GAF_STATUS_LOCKED; return; }

    uint32_t base = usart == 1u ? USART1_BASE : USART2_BASE;
    uint32_t apb1_saved = REG32(RCC_BASE + 0x1cu);
    uint32_t apb2_saved = REG32(RCC_BASE + 0x18u);
    REG32(RCC_BASE + 0x18u) = apb2_saved | 1u | (usart == 1u ? (1u << 14u) : 0u);
    if (usart == 2u) REG32(RCC_BASE + 0x1cu) = apb1_saved | (1u << 17u);

    uint32_t mapr_saved = REG32(AFIO_BASE + 0x04u) & 0x00ffffffu;
    if (usart == 1u && remap) REG32(AFIO_BASE + 0x04u) = mapr_saved | (1u << 2u);

    uint32_t tx_port = (usart == 1u && remap) ? GPIOB_BASE : GPIOA_BASE;
    uint32_t tx_pin = usart == 1u ? (remap ? 6u : 9u) : 2u;
    uint32_t ck_port = GPIOA_BASE;
    uint32_t ck_pin = usart == 1u ? 8u : 4u;

    set_pin_cfg(tx_port, tx_pin, 0xau); /* AF PP */
    if (clken) set_pin_cfg(ck_port, ck_pin, 0xau);

    REG32(base + 0x0cu) = 0u;
    REG32(base + 0x10u) = cr2_cfg | (clken ? (1u << 11u) : 0u); /* CLKEN */
    REG32(base + 0x14u) = ctse ? (1u << 9u) : 0u; /* CTSE */
    REG32(base + 0x08u) = brr;
    REG32(base + 0x0cu) = (1u << 13u) | (1u << 3u) | (cr1_fmt & 0x1600u); /* UE | TE | M/PCE/PS */

    delay_us(150u); /* idle high before start bit */
    (void)REG32(base + 0x00u); /* read SR before writing DR to clear TC */
    REG32(base + 0x04u) = tx_word;
    uint32_t start = cycles();
    uint32_t limit = timeout_us * TICKS_PER_US;
    uint32_t done = 0u;
    while ((cycles() - start) < limit) {
        if (REG32(base + 0x00u) & (1u << 6u)) { done = 1u; break; } /* TC */
    }
    uint32_t sr = REG32(base + 0x00u);
    uint32_t elapsed = cycles() - start;

    REG32(base + 0x0cu) = 0u;
    REG32(base + 0x10u) = 0u;
    REG32(base + 0x14u) = 0u;
    set_pin_cfg(tx_port, tx_pin, 0x4u);
    if (clken) set_pin_cfg(ck_port, ck_pin, 0x4u);
    REG32(AFIO_BASE + 0x04u) = mapr_saved;
    REG32(RCC_BASE + 0x1cu) = apb1_saved;
    REG32(RCC_BASE + 0x18u) = apb2_saved;

    r->flags = sr;
    r->val0 = done;
    r->val1 = tx_word;
    r->val2 = elapsed;
    r->val3 = (REG32(tx_port + 0x08u) >> tx_pin) & 1u;
    r->status = done ? GAF_STATUS_OK : GAF_STATUS_TIMEOUT;
}

static void exec_usart_rx_rts(const gaf_case_t *c, gaf_result_t *r) {
    uint32_t usart = c->route & 0xfu;
    uint32_t remap = (c->route >> 4u) & 1u;
    uint32_t rtse = (c->route >> 8u) & 1u;
    uint32_t brr = c->p0 & 0xffffu;
    uint32_t cr1_fmt = c->p1 & 0xffffu;
    uint32_t cr2_cfg = (c->p1 >> 16u) & 0xffffu;
    uint32_t timeout_us = c->p3 ? c->p3 : 15000u;

    if ((usart != 1u && usart != 2u) || (usart == 2u && remap) || timeout_us > 20000u) {
        r->status = GAF_STATUS_INVALID;
        return;
    }
    uint32_t base = usart == 1u ? USART1_BASE : USART2_BASE;
    uint32_t apb1_saved = REG32(RCC_BASE + 0x1cu);
    uint32_t apb2_saved = REG32(RCC_BASE + 0x18u);
    REG32(RCC_BASE + 0x18u) = apb2_saved | 1u | (usart == 1u ? (1u << 14u) : 0u);
    if (usart == 2u) REG32(RCC_BASE + 0x1cu) = apb1_saved | (1u << 17u);

    uint32_t mapr_saved = REG32(AFIO_BASE + 0x04u) & 0x00ffffffu;
    if (usart == 1u && remap) REG32(AFIO_BASE + 0x04u) = mapr_saved | (1u << 2u);
    if (rtse && usart == 2u && !gpio_is_locked()) set_pin_cfg(GPIOA_BASE, 1u, 0xau); /* PA1 RTS AF PP */

    REG32(base + 0x0cu) = 0u;
    REG32(base + 0x10u) = cr2_cfg;
    REG32(base + 0x14u) = rtse ? (1u << 8u) : 0u;
    REG32(base + 0x08u) = brr;
    REG32(base + 0x0cu) = (1u << 13u) | (1u << 2u) | (cr1_fmt & 0x1600u); /* UE | RE */
    (void)REG32(base + 0x00u);
    (void)REG32(base + 0x04u);

    uint32_t start = cycles();
    uint32_t limit = timeout_us * TICKS_PER_US;
    uint32_t sr = 0u, got = 0u, rx = 0u, rts_before = 0u, rts_after = 0u;
    while ((cycles() - start) < limit) {
        sr = REG32(base + 0x00u);
        if (sr & (1u << 5u)) { /* RXNE */
            rts_before = (REG32(GPIOA_BASE + 0x08u) >> 1u) & 1u;
            rx = REG32(base + 0x04u) & 0x1ffu;
            delay_us(2u);
            rts_after = (REG32(GPIOA_BASE + 0x08u) >> 1u) & 1u;
            got = 1u;
            break;
        }
    }

    REG32(base + 0x0cu) = 0u;
    REG32(base + 0x14u) = 0u;
    if (rtse && usart == 2u && !gpio_is_locked()) set_pin_cfg(GPIOA_BASE, 1u, 0x4u);
    REG32(AFIO_BASE + 0x04u) = mapr_saved;
    REG32(RCC_BASE + 0x1cu) = apb1_saved;
    REG32(RCC_BASE + 0x18u) = apb2_saved;

    r->flags = sr;
    r->val0 = rx;
    r->val1 = got;
    r->val2 = rts_before;
    r->val3 = rts_after;
    r->status = got ? GAF_STATUS_OK : GAF_STATUS_TIMEOUT;
}

static void exec_spi1_xfer(const gaf_case_t *c, gaf_result_t *r) {
    uint32_t role = c->route & 1u; /* 0=master, 1=slave */
    uint32_t mode = (c->route >> 4u) & 3u;
    uint32_t dff16 = (c->route >> 8u) & 1u;
    uint32_t lsb = (c->route >> 12u) & 1u;
    uint32_t br = c->p0 & 7u;
    uint32_t tx_word = c->p1 & 0xffffu;
    uint32_t timeout_us = c->p3 ? c->p3 : 10000u;

    if (timeout_us > 20000u) { r->status = GAF_STATUS_INVALID; return; }
    if (role == 0u && gpio_is_locked()) { r->status = GAF_STATUS_LOCKED; return; }

    uint32_t apb2_saved = REG32(RCC_BASE + 0x18u);
    REG32(RCC_BASE + 0x18u) = apb2_saved | (1u << 12u); /* SPI1EN */

    if (role == 0u) {
        /* Master: PA5=SCK (AF PP), PA7=MOSI (AF PP), PA4=NSS (GP PP manual), PA6=MISO (input) */
        REG32(GPIOA_BASE + 0x10u) = (1u << 4u); /* NSS high */
        set_pin_cfg(GPIOA_BASE, 4u, 0x2u);
        set_pin_cfg(GPIOA_BASE, 5u, 0xau);
        set_pin_cfg(GPIOA_BASE, 7u, 0xau);
        set_pin_cfg(GPIOA_BASE, 6u, 0x4u);
    } else if (!gpio_is_locked() && (c->p2 & 1u)) {
        /* Slave TX enabled on PA6=MISO */
        set_pin_cfg(GPIOA_BASE, 6u, 0xau);
    }

    uint32_t cr1 = (mode & 3u) | (br << 3u) | (lsb << 7u) | (dff16 << 11u);
    if (role == 0u) cr1 |= (1u << 2u) | (1u << 8u) | (1u << 9u); /* MSTR | SSI | SSM */
    REG32(SPI1_BASE + 0x00u) = cr1;
    REG32(SPI1_BASE + 0x04u) = 0u;
    REG32(SPI1_BASE + 0x00u) = cr1 | (1u << 6u); /* SPE */

    if (role == 0u) {
        delay_us(50u);
        REG32(GPIOA_BASE + 0x14u) = (1u << 4u); /* NSS low */
        delay_us(20u);
        REG32(SPI1_BASE + 0x0cu) = tx_word;
    } else if (c->p2 & 1u) {
        REG32(SPI1_BASE + 0x0cu) = tx_word;
    }

    uint32_t start = cycles();
    uint32_t limit = timeout_us * TICKS_PER_US;
    uint32_t sr = 0u, got = 0u, rx = 0u;
    while ((cycles() - start) < limit) {
        sr = REG32(SPI1_BASE + 0x08u);
        if (sr & 1u) { /* RXNE */
            rx = REG32(SPI1_BASE + 0x0cu) & 0xffffu;
            got = 1u;
            break;
        }
    }
    if (role == 0u) {
        while ((REG32(SPI1_BASE + 0x08u) & (1u << 7u)) && (cycles() - start) < limit) { }
        delay_us(20u);
        REG32(GPIOA_BASE + 0x10u) = (1u << 4u); /* NSS high */
    }
    sr = REG32(SPI1_BASE + 0x08u);

    REG32(SPI1_BASE + 0x00u) = 0u;
    if (role == 0u) {
        set_pin_cfg(GPIOA_BASE, 4u, 0x4u);
        set_pin_cfg(GPIOA_BASE, 5u, 0x4u);
        set_pin_cfg(GPIOA_BASE, 7u, 0x4u);
        REG32(GPIOA_BASE + 0x14u) = (1u << 4u);
    } else if (!gpio_is_locked() && (c->p2 & 1u)) {
        set_pin_cfg(GPIOA_BASE, 6u, 0x4u);
    }
    REG32(RCC_BASE + 0x18u) = apb2_saved;

    r->flags = sr;
    r->val0 = rx;
    r->val1 = got;
    r->val2 = cr1;
    r->val3 = (REG32(GPIOA_BASE + 0x08u) >> 6u) & 1u;
    r->status = got ? GAF_STATUS_OK : GAF_STATUS_TIMEOUT;
}

static void exec_i2c1_probe(const gaf_case_t *c, gaf_result_t *r) {
    uint32_t remap = c->route & 1u;
    uint32_t ccr = c->p0 ? (c->p0 & 0xfffu) : 40u;
    uint32_t addr7 = c->p1 & 0xfeu;
    if (gpio_is_locked()) { r->status = GAF_STATUS_LOCKED; return; }

    uint32_t scl_pin = remap ? 8u : 6u;
    uint32_t sda_pin = remap ? 9u : 7u;
    uint32_t pin_mask = (1u << scl_pin) | (1u << sda_pin);

    uint32_t apb1_saved = REG32(RCC_BASE + 0x1cu);
    uint32_t apb2_saved = REG32(RCC_BASE + 0x18u);
    REG32(RCC_BASE + 0x18u) = apb2_saved | 1u; /* AFIOEN */
    REG32(RCC_BASE + 0x1cu) = apb1_saved | (1u << 21u); /* I2C1EN */
    uint32_t mapr_saved = REG32(AFIO_BASE + 0x04u) & 0x00ffffffu;
    if (remap) REG32(AFIO_BASE + 0x04u) = mapr_saved | (1u << 1u); /* I2C1_REMAP */

    /* Configure AF Open-Drain 2MHz (CNF=11, MODE=10 -> 0xe) */
    set_pin_cfg(GPIOB_BASE, scl_pin, 0xeu);
    set_pin_cfg(GPIOB_BASE, sda_pin, 0xeu);
    delay_us(50u);
    uint32_t idr_idle = (REG32(GPIOB_BASE + 0x08u) & pin_mask) >> scl_pin;

    uint32_t sr1_start = 0u, sr1_addr = 0u, sr2_end = 0u;
    uint32_t status = GAF_STATUS_BUS_LOW;

    if (idr_idle == 3u) {
        REG32(I2C1_BASE + 0x00u) = (1u << 15u); /* SWRST */
        REG32(I2C1_BASE + 0x00u) = 0u;
        REG32(I2C1_BASE + 0x04u) = 8u; /* 8 MHz PCLK1 */
        REG32(I2C1_BASE + 0x1cu) = ccr;
        REG32(I2C1_BASE + 0x20u) = 9u; /* TRISE */
        REG32(I2C1_BASE + 0x00u) = 1u; /* PE */
        REG32(I2C1_BASE + 0x00u) = 1u | (1u << 8u); /* START */
        uint32_t start = cycles();
        while ((cycles() - start) < 4000u * TICKS_PER_US) {
            sr1_start = REG32(I2C1_BASE + 0x14u);
            if (sr1_start & 1u) break; /* SB */
        }
        if (sr1_start & 1u) {
            REG32(I2C1_BASE + 0x10u) = addr7;
            uint32_t t2 = cycles();
            while ((cycles() - t2) < 4000u * TICKS_PER_US) {
                sr1_addr = REG32(I2C1_BASE + 0x14u);
                if (sr1_addr & ((1u << 1u) | (1u << 10u))) break; /* ADDR or AF */
            }
            sr2_end = REG32(I2C1_BASE + 0x18u);
            REG32(I2C1_BASE + 0x00u) = 1u | (1u << 9u); /* STOP */
            delay_us(100u);
            status = GAF_STATUS_OK;
        } else {
            status = GAF_STATUS_TIMEOUT;
        }
        REG32(I2C1_BASE + 0x00u) = 0u;
    }

    uint32_t idr_after = (REG32(GPIOB_BASE + 0x08u) & pin_mask) >> scl_pin;
    set_pin_cfg(GPIOB_BASE, scl_pin, 0x4u);
    set_pin_cfg(GPIOB_BASE, sda_pin, 0x4u);
    REG32(AFIO_BASE + 0x04u) = mapr_saved;
    REG32(RCC_BASE + 0x1cu) = apb1_saved;
    REG32(RCC_BASE + 0x18u) = apb2_saved;

    r->flags = (sr2_end << 16u) | (sr1_addr ? sr1_addr : sr1_start);
    r->val0 = idr_idle;
    r->val1 = sr1_start;
    r->val2 = sr1_addr;
    r->val3 = idr_after;
    r->status = status;
}

static void exec_adc_scan_dma(const gaf_case_t *c, gaf_result_t *r) {
    uint32_t count = c->route & 0xfu;
    if (count < 1u || count > 8u) { r->status = GAF_STATUS_INVALID; return; }
    uint32_t sqr3 = c->p0;
    uint32_t sqr2 = c->p1 & 0x3ffu; /* channels 7..8 */
    uint32_t smpr = (c->p1 >> 16u) & 7u;
    uint32_t psc = (c->p2 >> 16u) & 0xffffu;
    uint32_t arr = c->p2 & 0xffffu;
    uint32_t pre_delay_us = (c->p3 >> 16u) & 0xffffu;
    uint32_t timeout_us = (c->p3 & 0xffffu) ? (c->p3 & 0xffffu) : 15000u;
    if (!arr || timeout_us > 20000u || pre_delay_us > 15000u) { r->status = GAF_STATUS_INVALID; return; }
    if (pre_delay_us) delay_us(pre_delay_us);

    volatile uint16_t buf[8] = {0, 0, 0, 0, 0, 0, 0, 0};
    uint32_t ahb_saved = REG32(RCC_BASE + 0x14u);
    uint32_t apb1_saved = REG32(RCC_BASE + 0x1cu);
    uint32_t apb2_saved = REG32(RCC_BASE + 0x18u);

    REG32(RCC_BASE + 0x14u) = ahb_saved | 1u; /* DMA1EN */
    REG32(RCC_BASE + 0x1cu) = apb1_saved | (1u << 1u); /* TIM3EN */
    REG32(RCC_BASE + 0x18u) = apb2_saved | (1u << 9u); /* ADC1EN */

    /* Configure DMA1 Channel 1 for ADC1 */
    REG32(DMA1_BASE + 0x08u) = 0u;
    REG32(DMA1_BASE + 0x04u) = 0xfu; /* IFCR clear ch1 */
    REG32(DMA1_BASE + 0x10u) = ADC1_BASE + 0x4cu; /* CPAR = ADC1_DR */
    REG32(DMA1_BASE + 0x14u) = (uint32_t)(uintptr_t)buf;
    REG32(DMA1_BASE + 0x0cu) = count;
    REG32(DMA1_BASE + 0x08u) = (1u << 0u) | (1u << 7u) | (1u << 8u) | (1u << 10u); /* EN | MINC | PSIZE=16 | MSIZE=16 */

    /* Configure ADC1 scan + DMA + TIM3_TRGO */
    uint32_t smpr2_val = 0u;
    for (uint32_t ch = 0; ch < 10u; ++ch) smpr2_val |= smpr << (ch * 3u);
    REG32(ADC1_BASE + 0x08u) = 0u;
    REG32(ADC1_BASE + 0x04u) = (1u << 8u); /* SCAN */
    REG32(ADC1_BASE + 0x10u) = smpr2_val;
    REG32(ADC1_BASE + 0x2cu) = (count - 1u) << 20u; /* SQR1.L */
    REG32(ADC1_BASE + 0x30u) = sqr2;
    REG32(ADC1_BASE + 0x34u) = sqr3;
    REG32(ADC1_BASE + 0x08u) = (1u << 0u) | (1u << 8u) | (4u << 17u) | (1u << 20u); /* ADON | DMA | EXTSEL=TIM3_TRGO | EXTTRIG */
    delay_us(5u);

    /* Configure TIM3 TRGO on update */
    REG32(TIM3_BASE + 0x00u) = 0u;
    REG32(TIM3_BASE + 0x04u) = (2u << 4u); /* MMS = 010 (Update) */
    REG32(TIM3_BASE + 0x28u) = psc;
    REG32(TIM3_BASE + 0x2cu) = arr;
    REG32(TIM3_BASE + 0x14u) = 1u; /* UG */
    REG32(TIM3_BASE + 0x10u) = 0u;
    REG32(TIM3_BASE + 0x00u) = 1u; /* CEN */

    uint32_t start = cycles();
    uint32_t limit = timeout_us * TICKS_PER_US;
    uint32_t isr = 0u, done = 0u;
    while ((cycles() - start) < limit) {
        isr = REG32(DMA1_BASE + 0x00u) & 0xfu;
        if (isr & 2u) { done = 1u; break; } /* TCIF1 */
    }
    uint32_t cndtr = REG32(DMA1_BASE + 0x0cu);

    REG32(TIM3_BASE + 0x00u) = 0u;
    REG32(ADC1_BASE + 0x08u) = 0u;
    REG32(DMA1_BASE + 0x08u) = 0u;
    REG32(DMA1_BASE + 0x04u) = 0xfu;
    REG32(RCC_BASE + 0x14u) = ahb_saved;
    REG32(RCC_BASE + 0x1cu) = apb1_saved;
    REG32(RCC_BASE + 0x18u) = apb2_saved;

    r->flags = isr | (cndtr << 8u);
    r->val0 = (uint32_t)buf[0] | ((uint32_t)buf[1] << 16u);
    r->val1 = (uint32_t)buf[2] | ((uint32_t)buf[3] << 16u);
    r->val2 = (uint32_t)buf[4] | ((uint32_t)buf[5] << 16u);
    r->val3 = (uint32_t)buf[6] | ((uint32_t)buf[7] << 16u);
    r->status = done ? GAF_STATUS_OK : GAF_STATUS_TIMEOUT;
}

static void exec_rcc_mco(const gaf_case_t *c, gaf_result_t *r) {
    uint32_t mco = c->route & 7u; /* 4=SYSCLK, 5=HSI */
    uint32_t hold_us = c->p0;
    if ((mco != 4u && mco != 5u) || hold_us > 10000u) { r->status = GAF_STATUS_INVALID; return; }
    if (gpio_is_locked()) { r->status = GAF_STATUS_LOCKED; return; }

    uint32_t cfgr_saved = REG32(RCC_BASE + 0x04u);
    set_pin_cfg(GPIOA_BASE, 8u, 0xbu); /* PA8 AF PP 50MHz */
    REG32(RCC_BASE + 0x04u) = (cfgr_saved & ~(7u << 24u)) | (mco << 24u);
    delay_us(hold_us);
    uint32_t cfgr_during = REG32(RCC_BASE + 0x04u);
    uint32_t idr_sample = (REG32(GPIOA_BASE + 0x08u) >> 8u) & 1u;

    REG32(RCC_BASE + 0x04u) = cfgr_saved;
    set_pin_cfg(GPIOA_BASE, 8u, 0x4u);

    r->flags = (cfgr_during >> 24u) & 7u;
    r->val0 = (REG32(RCC_BASE + 0x04u) >> 24u) & 7u;
    r->val1 = idr_sample;
    r->val2 = 0u;
    r->val3 = 0u;
    r->status = GAF_STATUS_OK;
}

static void run_batch(volatile gaf_mailbox_t *mb, const gaf_case_t *cases, gaf_result_t *results) {
    uint32_t count = mb->case_count;
    if (count > GAF_MAX_CASES) {
        mb->status = GAF_STATUS_INVALID;
        return;
    }
    mb->batch_start_cycles = cycles();
    for (uint32_t i = 0; i < count; ++i) {
        gaf_result_t res = {0, 0, 0, 0, 0, 0, 0, 0};
        uint32_t t0 = cycles();
        switch (cases[i].op) {
            case GAF_OP_NOP:          res.status = GAF_STATUS_OK; break;
            case GAF_OP_GPIO_MODE:    exec_gpio_mode(&cases[i], &res); break;
            case GAF_OP_GPIO_LOCK:    exec_gpio_lock(&cases[i], &res); break;
            case GAF_OP_EXTI_ROUTE:   exec_exti_route(&cases[i], &res); break;
            case GAF_OP_TIM_OC:       exec_tim_oc(&cases[i], &res); break;
            case GAF_OP_TIM_IC_ETR:   exec_tim_ic_etr(&cases[i], &res); break;
            case GAF_OP_USART_TX_CK:  exec_usart_tx_ck(&cases[i], &res); break;
            case GAF_OP_USART_RX_RTS: exec_usart_rx_rts(&cases[i], &res); break;
            case GAF_OP_SPI1_XFER:    exec_spi1_xfer(&cases[i], &res); break;
            case GAF_OP_I2C1_PROBE:   exec_i2c1_probe(&cases[i], &res); break;
            case GAF_OP_ADC_SCAN_DMA: exec_adc_scan_dma(&cases[i], &res); break;
            case GAF_OP_RCC_MCO:      exec_rcc_mco(&cases[i], &res); break;
            default:                  res.status = GAF_STATUS_INVALID; break;
        }
        res.dwt_cycles = cycles() - t0;
        res.checksum = fnv1a_words(&res.status, 7u);
        results[i] = res;
    }
    mb->batch_end_cycles = cycles();
    mb->result_checksum = fnv1a_words((const uint32_t *)results, count * 8u);
    mb->status = GAF_STATUS_OK;
}

__attribute__((noreturn)) void Agent_Reset_Handler(void) {
    /* Enable DWT CYCCNT and GPIOA/GPIOB/AFIO clocks */
    REG32(DEMCR_ADDR) |= (1u << 24u);
    REG32(DWT_CYCCNT) = 0u;
    REG32(DWT_CTRL) |= 1u;
    REG32(RCC_BASE + 0x18u) |= (1u << 0u) | (1u << 2u) | (1u << 3u); /* AFIO | IOPA | IOPB */

    volatile gaf_mailbox_t *mb = (volatile gaf_mailbox_t *)GAF_MAILBOX_ADDR;
    const gaf_case_t *cases = (const gaf_case_t *)GAF_CASES_ADDR;
    gaf_result_t *results = (gaf_result_t *)GAF_RESULTS_ADDR;

    uint32_t t0 = cycles();
    uint32_t t1 = cycles();
    mb->dwt_overhead = t1 - t0;
    mb->abi_version = GAF_ABI_VERSION;
    mb->ack = mb->sequence;
    mb->status = GAF_STATUS_OK;
    __asm__ volatile("dsb" ::: "memory");
    mb->magic = GAF_MAGIC;

    for (;;) {
        uint32_t seq = mb->sequence;
        if (seq != mb->ack) {
            run_batch(mb, cases, results);
            __asm__ volatile("dsb" ::: "memory");
            mb->ack = seq;
            if (mb->batch_flags & 1u) {
                /* Single-batch exit mode for offline emulator replay */
                __asm__ volatile("bkpt #0");
            }
        }
    }
}

__attribute__((section(".isr_vector"), used))
const uint32_t agent_vectors[2] = {
    (uint32_t)(uintptr_t)&_agent_stack_top,
    (uint32_t)(uintptr_t)Agent_Reset_Handler
};
