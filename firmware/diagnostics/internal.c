#include "internal.h"

#include "board/onboard.h"
#include "protocol/wire.h"
#include "hardware/clocks.h"
#include "hardware/dma.h"
#include "hardware/i2c.h"
#include "hardware/pio.h"
#include "hardware/pwm.h"
#include "hardware/spi.h"
#include "hardware/uart.h"
#include "pico/time.h"

#include <string.h>

enum { INTERNAL_PASS, INTERNAL_FAIL, INTERNAL_BUSY, INTERNAL_TIMEOUT, INTERNAL_OWNER = 32 };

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
    static volatile uint32_t scratch[256];
    for (uint32_t pattern = 0; pattern < 2; ++pattern) {
        for (size_t index = 0; index < 256; ++index) {
            scratch[index] = (uint32_t)index ^ (pattern ? UINT32_MAX : 0);
        }
        for (size_t index = 0; index < 256; ++index) {
            if (scratch[index] != ((uint32_t)index ^ (pattern ? UINT32_MAX : 0))) {
                *detail = (uint32_t)index;
                return INTERNAL_FAIL;
            }
        }
    }
    *detail = sizeof(scratch);
    return INTERNAL_PASS;
}

static uint8_t check_pio(probe_resources *resources, uint32_t *detail) {
    const uint16_t code[] = {pio_encode_set(pio_x, 21), pio_encode_mov(pio_isr, pio_x),
        pio_encode_push(false, true)};
    const pio_program_t program = {.instructions = code, .length = 3, .origin = -1};
    int sm = pio_claim_unused_sm(pio0, false);
    if (sm < 0) {
        return INTERNAL_BUSY;
    }
    int offset = pio_add_program(pio0, &program);
    uint8_t result = INTERNAL_BUSY;
    if (offset >= 0) {
        const probe_claim claims[] = {{RES_PIO_SM, (uint8_t)sm, true},
            {RES_PIO_WORD, (uint8_t)offset, true}, {RES_PIO_WORD, (uint8_t)(offset + 1), true},
            {RES_PIO_WORD, (uint8_t)(offset + 2), true}};
        if (probe_claim_resources(resources, INTERNAL_OWNER, claims, 4)) {
            pio_sm_config config = pio_get_default_sm_config();
            sm_config_set_wrap(&config, (uint)offset, (uint)(offset + 2));
            pio_sm_init(pio0, (uint)sm, (uint)offset, &config);
            pio_sm_set_enabled(pio0, (uint)sm, true);
            uint64_t deadline = time_us_64() + 1000;
            while (pio_sm_is_rx_fifo_empty(pio0, (uint)sm) && time_us_64() < deadline) {
                tight_loop_contents();
            }
            if (pio_sm_is_rx_fifo_empty(pio0, (uint)sm)) {
                result = INTERNAL_TIMEOUT;
            } else {
                *detail = pio_sm_get(pio0, (uint)sm);
                result = *detail == 21 ? INTERNAL_PASS : INTERNAL_FAIL;
            }
            pio_sm_set_enabled(pio0, (uint)sm, false);
            pio_sm_clear_fifos(pio0, (uint)sm);
            probe_release_resources(resources, INTERNAL_OWNER);
        }
        pio_remove_program(pio0, &program, (uint)offset);
    }
    pio_sm_unclaim(pio0, (uint)sm);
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

static volatile bool alarm_fired;
static uint64_t alarm_time;

static void alarm_callback(uint alarm) {
    (void)alarm;
    alarm_time = time_us_64();
    alarm_fired = true;
}

static uint8_t check_alarm(probe_resources *resources, uint32_t *detail) {
    int alarm = hardware_alarm_claim_unused(false);
    if (alarm < 0) return INTERNAL_BUSY;
    const probe_claim claim = {RES_TIMER, (uint8_t)alarm, true};
    if (!probe_claim_resources(resources, INTERNAL_OWNER, &claim, 1)) {
        hardware_alarm_unclaim((uint)alarm);
        return INTERNAL_BUSY;
    }
    alarm_fired = false;
    hardware_alarm_set_callback((uint)alarm, alarm_callback);
    uint64_t expected = time_us_64() + 500;
    bool missed = hardware_alarm_set_target((uint)alarm, from_us_since_boot(expected));
    while (!missed && !alarm_fired && time_us_64() < expected + 1000) tight_loop_contents();
    hardware_alarm_cancel((uint)alarm);
    hardware_alarm_set_callback((uint)alarm, NULL);
    hardware_alarm_unclaim((uint)alarm);
    probe_release_resources(resources, INTERNAL_OWNER);
    if (!alarm_fired) return INTERNAL_TIMEOUT;
    if (alarm_time < expected) return INTERNAL_FAIL;
    *detail = (uint32_t)(alarm_time - expected);
    return INTERNAL_PASS;
}

static uint8_t check_peripheral(probe_resources *resources, uint8_t test, uint32_t *detail) {
    probe_resource_kind kind = test == 5 ? RES_PWM : test == 6 ? RES_UART : test == 7 ? RES_SPI : RES_I2C;
    const probe_claim claim = {kind, 0, true};
    if (!probe_claim_resources(resources, INTERNAL_OWNER, &claim, 1)) return INTERNAL_BUSY;
    bool passed = false;
    if (test == 5) {
        pwm_config config = pwm_get_default_config();
        pwm_config_set_wrap(&config, 511);
        pwm_init(0, &config, true);
        pwm_set_chan_level(0, PWM_CHAN_A, 127);
        uint16_t initial = pwm_get_counter(0);
        busy_wait_us_32(2);
        uint16_t final = pwm_get_counter(0);
        passed = initial != final && pwm_hw->slice[0].top == 511 && (pwm_hw->slice[0].cc & 0xffffu) == 127;
        *detail = final;
        pwm_init(0, &(pwm_config){.div = 16, .top = UINT16_MAX}, false);
    } else if (test == 6) {
        *detail = uart_init(uart0, 115200);
        uart_get_hw(uart0)->cr |= UART_UARTCR_LBE_BITS;
        uart_putc_raw(uart0, 0x5a);
        uint64_t deadline = time_us_64() + 1000;
        while (!uart_is_readable(uart0) && time_us_64() < deadline) tight_loop_contents();
        passed = uart_is_readable(uart0) && (uint8_t)uart_getc(uart0) == 0x5a;
        uart_deinit(uart0);
    } else if (test == 7) {
        *detail = spi_init(spi0, 1000000);
        spi_get_hw(spi0)->cr1 |= SPI_SSPCR1_LBM_BITS;
        spi_get_hw(spi0)->dr = 0x6b;
        uint64_t deadline = time_us_64() + 1000;
        while (!spi_is_readable(spi0) && time_us_64() < deadline) tight_loop_contents();
        passed = spi_is_readable(spi0) && (uint8_t)spi_get_hw(spi0)->dr == 0x6b;
        spi_deinit(spi0);
    } else {
        *detail = i2c_init(i2c0, 100000);
        i2c_hw_t *hw = i2c_get_hw(i2c0);
        passed = *detail && (hw->enable & 1u) && hw->fs_scl_hcnt && hw->fs_scl_lcnt;
        i2c_deinit(i2c0);
    }
    probe_release_resources(resources, INTERNAL_OWNER);
    return passed ? INTERNAL_PASS : INTERNAL_FAIL;
}

uint8_t probe_internal_test(probe_resources *resources, uint8_t test, uint32_t *detail) {
    switch (test) {
        case 0: return check_gpio(detail);
        case 1: return check_sram(detail);
        case 2: return check_pio(resources, detail);
        case 3: return check_dma(resources, detail);
        case 4: return check_alarm(resources, detail);
        default: return check_peripheral(resources, test, detail);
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