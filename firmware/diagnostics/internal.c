#include "internal.h"

#include "board/onboard.h"
#include "protocol/wire.h"
#include "resource/pio_dma.h"
#include "hardware/clocks.h"
#include "hardware/dma.h"
#include "hardware/i2c.h"
#include "hardware/irq.h"
#include "hardware/pio.h"
#include "hardware/pwm.h"
#include "hardware/spi.h"
#include "hardware/uart.h"
#include "pico/multicore.h"
#include "pico/time.h"
#if PROBE_MACRO_PERSISTENCE || PROBE_BENCH_PERSISTENCE || PROBE_RUNTIME_PINOUT
#include "pico/flash.h"
#endif

#include <stdatomic.h>
#include <string.h>

enum { INTERNAL_PASS, INTERNAL_FAIL, INTERNAL_BUSY, INTERNAL_TIMEOUT, INTERNAL_PROTECTED, INTERNAL_OWNER = 32 };

static uint8_t check_gpio(uint32_t *first_invalid) {
    for (unsigned pin = 0; pin <= 28; ++pin) {
        if (pin == PROBE_BUTTON_PIN || pin == PROBE_LED1_PIN || pin == PROBE_LED2_PIN) {
            continue;
        }
        uint8_t status[2];
        if (!board_gpio_status((uint8_t)pin, status) || status[0] != GPIO_FUNC_SIO ||
            (status[1] & (2u | 4u | 8u | 16u)) != 16u) {
            *first_invalid = pin;
            return INTERNAL_FAIL;
        }
    }
    *first_invalid = 26;
    return INTERNAL_PASS;
}

static uint8_t check_sram(uint32_t *detail) {
    enum { WORDS = 4096 };
    static volatile uint32_t scratch[WORDS];
    for (uint32_t pattern = 0; pattern < 2; ++pattern) {
        for (size_t index = 0; index < WORDS; ++index) {
            scratch[index] = (uint32_t)index ^ (pattern ? UINT32_MAX : 0);
        }
        for (size_t index = 0; index < WORDS; ++index) {
            if (scratch[index] != ((uint32_t)index ^ (pattern ? UINT32_MAX : 0))) {
                *detail = (uint32_t)index;
                return INTERNAL_FAIL;
            }
        }
    }
    *detail = sizeof(scratch);
    return INTERNAL_PASS;
}

static uint8_t check_pio(probe_resources *resources, uint8_t instance, bool full, uint32_t *detail) {
    PIO const blocks[] = {pio0, pio1, pio2};
    uint block = instance / 4;
    uint sm = instance % 4;
    PIO pio = blocks[block];
    uint16_t code[32];
    uint length = full ? 32 : 3;
    code[0] = pio_encode_set(pio_x, full ? 1 : 21);
    code[1] = pio_encode_mov(pio_isr, full ? pio_null : pio_x);
    for (uint word = 2; word + 1 < length; ++word) code[word] = pio_encode_in(pio_x, 1);
    code[length - 1] = pio_encode_push(false, true);
    const pio_program_t program = {.instructions = code, .length = (uint8_t)length, .origin = -1};
    if (pio_sm_is_claimed(pio, sm)) {
        return INTERNAL_BUSY;
    }
    pio_sm_claim(pio, sm);
    int offset = pio_add_program(pio, &program);
    uint8_t result = INTERNAL_BUSY;
    if (offset >= 0) {
        probe_claim claims[33] = {{RES_PIO_SM, instance, true}};
        for (uint word = 0; word < length; ++word) {
            claims[1 + word] = (probe_claim){RES_PIO_WORD, (uint8_t)(32 * block + offset + word), true};
        }
        if (probe_claim_resources(resources, INTERNAL_OWNER, claims, length + 1)) {
            pio_sm_config config = pio_get_default_sm_config();
            sm_config_set_wrap(&config, (uint)offset, (uint)offset + length - 1);
            sm_config_set_in_shift(&config, false, false, 32);
            pio_sm_init(pio, sm, (uint)offset, &config);
            pio_sm_set_enabled(pio, sm, true);
            uint64_t deadline = time_us_64() + 1000;
            while (pio_sm_is_rx_fifo_empty(pio, sm) && time_us_64() < deadline) {
                tight_loop_contents();
            }
            if (pio_sm_is_rx_fifo_empty(pio, sm)) {
                result = INTERNAL_TIMEOUT;
            } else {
                *detail = pio_sm_get(pio, sm);
                result = *detail == (full ? UINT32_C(0x1fffffff) : 21) ? INTERNAL_PASS : INTERNAL_FAIL;
            }
            pio_sm_set_enabled(pio, sm, false);
            pio_sm_clear_fifos(pio, sm);
            probe_release_resources(resources, INTERNAL_OWNER);
        }
        pio_remove_program(pio, &program, (uint)offset);
    }
    pio_sm_unclaim(pio, sm);
    return result;
}

static uint8_t check_dma(probe_resources *resources, uint32_t *detail) {
    int first = dma_claim_unused_channel(false);
    int second = dma_claim_unused_channel(false);
    if (first < 0 || second < 0) {
        if (first >= 0) dma_channel_unclaim((uint)first);
        if (second >= 0) dma_channel_unclaim((uint)second);
        return INTERNAL_BUSY;
    }
    const probe_claim claims[] = {{RES_DMA, (uint8_t)first, true}, {RES_DMA, (uint8_t)second, true}};
    uint8_t result = INTERNAL_BUSY;
    if (probe_claim_resources(resources, INTERNAL_OWNER, claims, 2)) {
        static uint32_t source[64], intermediate[64], destination[64];
        for (size_t index = 0; index < 64; ++index) source[index] = UINT32_C(0xca126ac0) ^ (uint32_t)index;
        memset(destination, 0, sizeof(destination));
        dma_channel_config one = dma_channel_get_default_config((uint)first);
        dma_channel_config two = dma_channel_get_default_config((uint)second);
        channel_config_set_write_increment(&one, true);
        channel_config_set_write_increment(&two, true);
        channel_config_set_chain_to(&one, (uint)second);
        uint32_t mask = (UINT32_C(1) << first) | (UINT32_C(1) << second);
        dma_hw->intr = mask;
        dma_channel_configure((uint)second, &two, destination, intermediate, 64, false);
        dma_channel_configure((uint)first, &one, intermediate, source, 64, true);
        uint64_t deadline = time_us_64() + 1000;
        while ((dma_hw->intr & mask) != mask && time_us_64() < deadline) tight_loop_contents();
        *detail = (dma_hw->intr & mask) == mask ? sizeof(destination) : 0;
        result = !*detail ? INTERNAL_TIMEOUT : memcmp(source, destination, sizeof(source)) ? INTERNAL_FAIL : INTERNAL_PASS;
        dma_channel_cleanup((uint)first);
        dma_channel_cleanup((uint)second);
        dma_hw->intr = mask;
        probe_release_resources(resources, INTERNAL_OWNER);
    }
    dma_channel_unclaim((uint)second);
    dma_channel_unclaim((uint)first);
    return result;
}

static volatile uint32_t dma_test_mask;
static volatile bool dma_irq_delivered;
static uint64_t dma_irq_time;

static void dma_test_irq(void) {
    if (dma_hw->ints1 & dma_test_mask) {
        dma_hw->ints1 = dma_test_mask;
        dma_irq_time = time_us_64();
        dma_irq_delivered = true;
    }
}

static uint8_t check_dma_channel(probe_resources *resources, uint8_t channel, uint32_t *detail) {
    const probe_claim claims[] = {{RES_DMA, channel, true}, {RES_IRQ, DMA_IRQ_1, true}};
    if (dma_channel_is_claimed(channel) || irq_get_exclusive_handler(DMA_IRQ_1) ||
        irq_has_shared_handler(DMA_IRQ_1) || irq_is_enabled(DMA_IRQ_1) || dma_hw->inte1 ||
        !probe_claim_resources(resources, INTERNAL_OWNER, claims, 2)) return INTERNAL_BUSY;

    static const uint32_t source[4] = {UINT32_C(0xa6c71b23), 0, UINT32_MAX, UINT32_C(0x5a55a55a)};
    static uint32_t destination[4];
    memset(destination, 0, sizeof(destination));
    dma_channel_claim(channel);
    dma_test_mask = UINT32_C(1) << channel;
    dma_irq_delivered = false;
    dma_hw->ints1 = dma_test_mask;
    irq_set_exclusive_handler(DMA_IRQ_1, dma_test_irq);
    dma_channel_set_irq1_enabled(channel, true);
    irq_set_enabled(DMA_IRQ_1, true);

    dma_channel_config config = dma_channel_get_default_config(channel);
    channel_config_set_write_increment(&config, true);
    const uint64_t start = time_us_64();
    dma_channel_configure(channel, &config, destination, source, 4, true);
    while (!dma_irq_delivered && time_us_64() - start < 1000) tight_loop_contents();

    irq_set_enabled(DMA_IRQ_1, false);
    dma_channel_set_irq1_enabled(channel, false);
    dma_channel_cleanup(channel);
    dma_hw->intr = dma_test_mask;
    irq_clear(DMA_IRQ_1);
    irq_remove_handler(DMA_IRQ_1, dma_test_irq);
    dma_channel_unclaim(channel);
    probe_release_resources(resources, INTERNAL_OWNER);
    if (!dma_irq_delivered) return INTERNAL_TIMEOUT;
    *detail = (uint32_t)(dma_irq_time - start);
    return memcmp(source, destination, sizeof(source)) ? INTERNAL_FAIL : INTERNAL_PASS;
}

static volatile bool alarm_fired;
static uint64_t alarm_time;
static timer_hw_t *alarm_timer;

static void alarm_callback(uint alarm) {
    (void)alarm;
    alarm_time = timer_time_us_64(alarm_timer);
    alarm_fired = true;
}

static uint8_t check_alarm(probe_resources *resources, int instance, uint32_t *detail) {
    timer_hw_t *timer = instance < 0 ? PICO_DEFAULT_TIMER_INSTANCE() : TIMER_INSTANCE(instance / 4);
    int alarm = instance < 0 ? timer_hardware_alarm_claim_unused(timer, false) : instance % 4;
    if (alarm < 0) return INTERNAL_BUSY;
    if (instance >= 0) {
        if (timer_hardware_alarm_is_claimed(timer, (uint)alarm)) return INTERNAL_PROTECTED;
        timer_hardware_alarm_claim(timer, (uint)alarm);
    }
    const probe_claim claim = {RES_TIMER, (uint8_t)(TIMER_NUM(timer) * 4 + alarm), true};
    if (!probe_claim_resources(resources, INTERNAL_OWNER, &claim, 1)) {
        timer_hardware_alarm_unclaim(timer, (uint)alarm);
        return INTERNAL_BUSY;
    }
    alarm_fired = false;
    alarm_timer = timer;
    timer_hardware_alarm_set_callback(timer, (uint)alarm, alarm_callback);
    uint64_t expected = timer_time_us_64(timer) + 500;
    bool missed = timer_hardware_alarm_set_target(timer, (uint)alarm, from_us_since_boot(expected));
    while (!missed && !alarm_fired && timer_time_us_64(timer) < expected + 1000) tight_loop_contents();
    timer_hardware_alarm_cancel(timer, (uint)alarm);
    timer_hardware_alarm_set_callback(timer, (uint)alarm, NULL);
    timer_hardware_alarm_unclaim(timer, (uint)alarm);
    probe_release_resources(resources, INTERNAL_OWNER);
    if (!alarm_fired) return INTERNAL_TIMEOUT;
    if (alarm_time < expected) return INTERNAL_FAIL;
    *detail = (uint32_t)(alarm_time - expected);
    return INTERNAL_PASS;
}

static uint8_t check_peripheral(probe_resources *resources, uint8_t test, uint8_t instance, uint32_t *detail) {
    probe_resource_kind kind = test == 5 ? RES_PWM : test == 6 ? RES_UART : test == 7 ? RES_SPI : RES_I2C;
    const probe_claim claim = {kind, instance, true};
    if (!probe_claim_resources(resources, INTERNAL_OWNER, &claim, 1)) return INTERNAL_BUSY;
    bool passed = false;
    if (test == 5) {
        pwm_config config = pwm_get_default_config();
        pwm_config_set_wrap(&config, 511);
        pwm_config_set_clkdiv(&config, 16.0f);
        pwm_init(instance, &config, true);
        pwm_set_chan_level(instance, PWM_CHAN_A, 127);
        uint16_t initial = pwm_get_counter(instance);
        busy_wait_us_32(2);
        uint16_t final = pwm_get_counter(instance);
        passed = initial != final && pwm_hw->slice[instance].top == 511 && (pwm_hw->slice[instance].cc & 0xffffu) == 127;
        *detail = final;
        pwm_config reset = pwm_get_default_config();
        pwm_init(instance, &reset, false);
    } else if (test == 6) {
        uart_inst_t *uart = instance ? uart1 : uart0;
        *detail = uart_init(uart, 115200);
        uart_get_hw(uart)->cr |= UART_UARTCR_LBE_BITS;
        uart_putc_raw(uart, 0x5a);
        uint64_t deadline = time_us_64() + 1000;
        while (!uart_is_readable(uart) && time_us_64() < deadline) tight_loop_contents();
        passed = uart_is_readable(uart) && (uint8_t)uart_getc(uart) == 0x5a;
        uart_deinit(uart);
    } else if (test == 7) {
        spi_inst_t *spi = instance ? spi1 : spi0;
        *detail = spi_init(spi, 1000000);
        spi_get_hw(spi)->cr1 |= SPI_SSPCR1_LBM_BITS;
        spi_get_hw(spi)->dr = 0x6b;
        uint64_t deadline = time_us_64() + 1000;
        while (!spi_is_readable(spi) && time_us_64() < deadline) tight_loop_contents();
        passed = spi_is_readable(spi) && (uint8_t)spi_get_hw(spi)->dr == 0x6b;
        spi_deinit(spi);
    } else {
        i2c_inst_t *i2c = instance ? i2c1 : i2c0;
        *detail = i2c_init(i2c, 100000);
        i2c_hw_t *hw = i2c_get_hw(i2c);
        passed = *detail && (hw->enable & 1u) && hw->fs_scl_hcnt && hw->fs_scl_lcnt;
        i2c_deinit(i2c);
    }
    probe_release_resources(resources, INTERNAL_OWNER);
    return passed ? INTERNAL_PASS : INTERNAL_FAIL;
}

static atomic_uint core_request, core_reply, core_busy_us;
#if PROBE_SYSTEM_WATCHDOG
static atomic_uint progress_request, progress_reply;

void probe_core_worker_challenge(unsigned challenge) {
    atomic_store_explicit(&progress_request, challenge, memory_order_release);
    __sev();
}

bool probe_core_worker_answered(unsigned challenge) {
    return atomic_load_explicit(&progress_reply, memory_order_acquire) == challenge;
}
#endif

uint32_t probe_core_worker_busy_us(void) {
    return atomic_load_explicit(&core_busy_us, memory_order_relaxed);
}

static unsigned core_result(unsigned token, unsigned core) {
    return (token ^ UINT32_C(0xc0235000)) + core;
}

#if PROBE_HIL_EXPERIMENTAL
// One producer, one consumer. The drive watchdog remains armed throughout a call.
static atomic_bool pending;
static uint32_t (*job)(uint32_t);
static uint32_t argument, result;
uint32_t __not_in_flash_func(probe_worker_call)(uint32_t (*callback)(uint32_t), uint32_t phase) {
    job = callback;
    argument = phase;
    atomic_store_explicit(&pending, true, memory_order_release);
    __sev();
    while (atomic_load_explicit(&pending, memory_order_acquire)) __wfe();
    return result;
}
#endif

static void __not_in_flash_func(core_worker)(void) {
#if PROBE_MACRO_PERSISTENCE || PROBE_BENCH_PERSISTENCE || PROBE_RUNTIME_PINOUT
    flash_safe_execute_core_init();
#endif
    unsigned previous = 0, busy = 0;
    for (;;) {
#if PROBE_SYSTEM_WATCHDOG
        unsigned challenge = atomic_load_explicit(&progress_request, memory_order_acquire);
        atomic_store_explicit(&progress_reply, challenge, memory_order_release);
#endif
#if PROBE_HIL_EXPERIMENTAL
        if (atomic_load_explicit(&pending, memory_order_acquire)) {
            uint32_t start = time_us_32();
            result = job(argument);
            busy += time_us_32() - start;
            atomic_store_explicit(&core_busy_us, busy, memory_order_relaxed);
            atomic_store_explicit(&pending, false, memory_order_release);
            __sev();
        }
#endif
        unsigned token = atomic_load_explicit(&core_request, memory_order_acquire);
        if (token != previous) {
            uint32_t start = time_us_32();
            previous = token;
            atomic_store_explicit(&core_reply, core_result(token, get_core_num()), memory_order_release);
            __sev();
            busy += time_us_32() - start;
            atomic_store_explicit(&core_busy_us, busy, memory_order_relaxed);
        }
        __wfe();
    }
}

void probe_internal_init(void) {
#if PROBE_HIL_EXPERIMENTAL
    static _Alignas(32) uint32_t stack[2048];
    multicore_launch_core1_with_stack(core_worker, stack, sizeof stack);
#else
    multicore_launch_core1(core_worker);
#endif
}

static uint8_t check_cores(uint32_t *detail) {
    if (get_core_num() != 0) return INTERNAL_FAIL;
    *detail = 0;
    for (unsigned sample = 0; sample < 16; ++sample) {
        unsigned token = atomic_load_explicit(&core_request, memory_order_relaxed) + 1u;
        uint64_t start = time_us_64();
        atomic_store_explicit(&core_request, token, memory_order_release);
        __sev();
        while (atomic_load_explicit(&core_reply, memory_order_acquire) != core_result(token, 1)) {
            if (time_us_64() - start >= 100) return INTERNAL_TIMEOUT;
        }
        uint32_t elapsed = (uint32_t)(time_us_64() - start);
        if (elapsed > *detail) *detail = elapsed;
    }
    return INTERNAL_PASS;
}

static uint8_t check_exhaustion(uint32_t *detail) {
    static probe_resources scratch;
    const probe_claim invalid = {RES_DMA, 16, true};
    probe_claim claims[16];
    for (size_t index = 0; index < 16; ++index) claims[index] = (probe_claim){RES_DMA, (uint8_t)index, true};
    memset(&scratch, 0, sizeof(scratch));
    if (!probe_claim_resources(&scratch, 1, claims, 16) || probe_claim_resources(&scratch, 2, claims, 16) ||
        probe_claim_resources(&scratch, 2, &invalid, 1)) return INTERNAL_FAIL;
    probe_release_resources(&scratch, 1);
    if (!probe_claim_resources(&scratch, 2, claims, 16)) return INTERNAL_FAIL;
    *detail = 16;
    return INTERNAL_PASS;
}

static void arm_engine_transfer(const probe_pio_dma *lease, uint index, uint32_t *destination) {
    uint sm = lease->sms[index], channel = lease->channels[index];
    pio_sm_config config = pio_get_default_sm_config();
    sm_config_set_wrap(&config, lease->offset, lease->offset + 3);
    pio_sm_init(lease->pio, sm, lease->offset, &config);
    dma_channel_config dma = dma_channel_get_default_config(channel);
    channel_config_set_read_increment(&dma, false);
    channel_config_set_dreq(&dma, pio_get_dreq(lease->pio, sm, false));
    dma_channel_configure(channel, &dma, destination, &lease->pio->rxf[sm], 1, true);
    pio_sm_set_enabled(lease->pio, sm, true);
}

static uint8_t check_engine_groups(probe_resources *resources, uint32_t *detail) {
    const uint16_t code[] = {pio_encode_pull(false, true), pio_encode_mov(pio_isr, pio_osr),
        pio_encode_push(false, true), pio_encode_jmp(3)};
    const pio_program_t program = {.instructions = code, .length = 4, .origin = -1};
    const probe_claim buffer = {RES_BUFFER, 1, true};
    probe_pio_dma first = {0}, second = {0}, conflict = {0};
    uint8_t result = INTERNAL_BUSY;
    if (!probe_pio_dma_claim(resources, &first, INTERNAL_OWNER, &program, 2, 2, &buffer, 1)) return result;
    if (probe_pio_dma_claim(resources, &conflict, 30, &program, 1, 1, &buffer, 1)) {
        result = INTERNAL_FAIL;
        goto cleanup;
    }
    if (!probe_pio_dma_claim(resources, &second, 31, &program, 1, 1, NULL, 0)) goto cleanup;
    uint32_t samples[3] = {0};
    arm_engine_transfer(&first, 0, &samples[0]);
    arm_engine_transfer(&first, 1, &samples[1]);
    arm_engine_transfer(&second, 0, &samples[2]);
    pio_sm_put(first.pio, first.sms[0], 101);
    pio_sm_put(first.pio, first.sms[1], 102);
    uint64_t deadline = time_us_64() + 1000;
    while ((dma_channel_is_busy(first.channels[0]) || dma_channel_is_busy(first.channels[1])) &&
           time_us_64() < deadline) tight_loop_contents();
    probe_pio_dma_release(resources, &first);
    if (samples[0] != 101 || samples[1] != 102 || !dma_channel_is_busy(second.channels[0])) {
        result = INTERNAL_FAIL;
        goto cleanup;
    }
    pio_sm_put(second.pio, second.sms[0], 103);
    deadline = time_us_64() + 1000;
    while (dma_channel_is_busy(second.channels[0]) && time_us_64() < deadline) tight_loop_contents();
    result = samples[2] == 103 ? INTERNAL_PASS : INTERNAL_FAIL;
    if (result == INTERNAL_PASS) *detail = 3;
cleanup:
    probe_pio_dma_release(resources, &conflict);
    probe_pio_dma_release(resources, &second);
    probe_pio_dma_release(resources, &first);
    return result;
}

static uint8_t check_instruction_exhaustion(probe_resources *resources, uint32_t *detail) {
    PIO const blocks[] = {pio0, pio1, pio2};
    uint16_t code[32];
    for (uint index = 0; index < 32; ++index) code[index] = pio_encode_nop();
    const pio_program_t full = {.instructions = code, .length = 32, .origin = -1};
    const pio_program_t small = {.instructions = code, .length = 1, .origin = -1};
    int offsets[] = {-1, -1, -1};
    probe_pio_dma lease = {0};
    uint8_t result = INTERNAL_BUSY;
    uint32_t dma_before = 0;
    for (uint channel = 0; channel < NUM_DMA_CHANNELS; ++channel) {
        if (dma_channel_is_claimed(channel)) dma_before |= UINT32_C(1) << channel;
    }
    for (uint block = 0; block < 3; ++block) {
        offsets[block] = pio_add_program(blocks[block], &full);
        if (offsets[block] < 0) goto cleanup;
    }
    result = INTERNAL_FAIL;
    if (probe_pio_dma_claim(resources, &lease, INTERNAL_OWNER, &small, 1, 1, NULL, 0)) goto cleanup;
    for (uint channel = 0; channel < NUM_DMA_CHANNELS; ++channel) {
        if (dma_channel_is_claimed(channel) != ((dma_before & (UINT32_C(1) << channel)) != 0)) goto cleanup;
    }
    pio_remove_program(blocks[1], &full, (uint)offsets[1]);
    offsets[1] = -1;
    if (!probe_pio_dma_claim(resources, &lease, INTERNAL_OWNER, &small, 1, 1, NULL, 0)) goto cleanup;
    if (lease.pio != blocks[1]) goto cleanup;
    result = INTERNAL_PASS;
    *detail = 3;
cleanup:
    probe_pio_dma_release(resources, &lease);
    for (uint block = 0; block < 3; ++block) {
        if (offsets[block] >= 0) pio_remove_program(blocks[block], &full, (uint)offsets[block]);
    }
    return result;
}

uint8_t probe_internal_test(probe_resources *resources, uint8_t test, uint32_t *detail) {
    if (test == 68) return check_instruction_exhaustion(resources, detail);
    if (test == 67) return check_engine_groups(resources, detail);
    if (test >= 59) return check_alarm(resources, test - 59, detail);
    if (test == 58) return check_exhaustion(detail);
    if (test >= 55) return check_peripheral(resources, (uint8_t)(test - 49), 1, detail);
    if (test >= 43) return check_peripheral(resources, 5, (uint8_t)(test - 43), detail);
    if (test == 42) return check_cores(detail);
    if (test >= 39) return check_pio(resources, (uint8_t)(4 * (test - 39)), true, detail);
    if (test == 38) return check_alarm(resources, -1, detail);
    if (test == 37) return check_alarm(resources, -1, detail);
    if (test >= 21) return check_dma_channel(resources, (uint8_t)(test - 21), detail);
    if (test >= 9) return check_pio(resources, (uint8_t)(test - 9), false, detail);
    switch (test) {
        case 0: return check_gpio(detail);
        case 1: return check_sram(detail);
        case 2: return check_pio(resources, 0, false, detail);
        case 3: return check_dma(resources, detail);
        case 4: return check_alarm(resources, -1, detail);
        default: return check_peripheral(resources, test, 0, detail);
    }
}

size_t probe_platform_report(uint8_t *data) {
    extern uint8_t __data_start__, __bss_end__;
    probe_put32(data, clock_get_hz(clk_sys));
    probe_put32(data + 4, clock_get_hz(clk_peri));
    probe_put32(data + 8, clock_get_hz(clk_usb));
    probe_put32(data + 12, 520 * 1024);
    probe_put32(data + 16, (uint32_t)((uintptr_t)&__bss_end__ - (uintptr_t)&__data_start__));
    uint32_t dma_channels = 0, state_machines = 0;
    for (unsigned index = 0; index < NUM_DMA_CHANNELS; ++index) {
        if (dma_channel_is_claimed(index)) dma_channels |= UINT32_C(1) << index;
    }
    PIO const blocks[] = {pio0, pio1, pio2};
    for (unsigned block = 0; block < 3; ++block) {
        for (unsigned sm = 0; sm < 4; ++sm) {
            if (pio_sm_is_claimed(blocks[block], sm)) state_machines |= UINT32_C(1) << (4 * block + sm);
        }
    }
    probe_put32(data + 20, dma_channels);
    probe_put32(data + 24, state_machines);
    return 28;
}