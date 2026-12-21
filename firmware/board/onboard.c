#include "onboard.h"

#include "pico/stdlib.h"
#include "hardware/structs/padsbank0.h"

static uint64_t test_until, changed_at, pressed_at, activity_start, activity_until, led_next_us;
static bool sample, stable, long_sent, led1_state, led2_state, led_synced;
static uint32_t data_prepared, data_driven;

bool board_gpio_status(uint8_t pin, uint8_t *status) {
    if (pin > 28) {
        return false;
    }
    uint32_t pad = pads_bank0_hw->io[pin];
    uint32_t io = io_bank0_hw->io[pin].status;
    status[0] = (uint8_t)gpio_get_function(pin);
    status[1] = (uint8_t)((gpio_get(pin) ? 1u : 0u) |
        ((io & IO_BANK0_GPIO0_STATUS_OETOPAD_BITS) ? 2u : 0u) |
        ((pad & PADS_BANK0_GPIO0_PUE_BITS) ? 4u : 0u) |
        ((pad & PADS_BANK0_GPIO0_PDE_BITS) ? 8u : 0u) |
        ((pad & PADS_BANK0_GPIO0_IE_BITS) ? 16u : 0u) |
        ((pad & PADS_BANK0_GPIO0_ISO_BITS) ? 32u : 0u) |
        ((pad & PADS_BANK0_GPIO0_OD_BITS) ? 64u : 0u));
    return true;
}

static void passive(unsigned pin) {
    gpio_set_oeover(pin, GPIO_OVERRIDE_LOW);
    gpio_disable_pulls(pin);
    gpio_init(pin);
}

bool board_data_prepare(uint32_t mask) {
    if (!mask || (mask & ~PROBE_BOARD_DATA_GPIO_MASK)) return false;
    data_prepared &= ~mask;
    data_driven &= ~mask;
    for (unsigned pin = 0; pin < PROBE_BOARD_DATA_GPIO_COUNT; ++pin) {
        if (mask & (UINT32_C(1) << pin)) {
            passive(pin);
            gpio_set_oeover(pin, GPIO_OVERRIDE_LOW);
        }
    }
    data_prepared |= mask;
    return true;
}

void __not_in_flash_func(board_data_mark_revoked)(uint32_t mask) {
    data_driven &= ~mask;
}

bool __not_in_flash_func(board_data_drive)(uint32_t mask, uint32_t values) {
    if (!mask || (mask & ~data_prepared) || (values & ~mask)) return false;
    if ((data_driven & mask) == mask) {
        gpio_put_masked(mask, values);
        return true;
    }
    gpio_put_masked(mask, values);
    for (unsigned pin = 0; pin < PROBE_BOARD_DATA_GPIO_COUNT; ++pin) {
        if (mask & (UINT32_C(1) << pin)) gpio_set_oeover(pin, GPIO_OVERRIDE_NORMAL);
    }
    gpio_set_dir_out_masked(mask);
    data_driven |= mask;
    return true;
}

bool board_data_release(uint32_t mask) {
    if (!mask || (mask & ~PROBE_BOARD_DATA_GPIO_MASK)) return false;
    data_prepared &= ~mask;
    data_driven &= ~mask;
    gpio_set_dir_in_masked(mask);
    for (unsigned pin = 0; pin < PROBE_BOARD_DATA_GPIO_COUNT; ++pin) {
        if (mask & (UINT32_C(1) << pin)) passive(pin);
    }
    return true;
}

bool board_data_inputs_valid(uint32_t mask) {
    if (!mask || (mask & ~PROBE_BOARD_DATA_GPIO_MASK)) return false;
    for (unsigned pin = 0; pin < PROBE_BOARD_DATA_GPIO_COUNT; ++pin) {
        if (!(mask & (UINT32_C(1) << pin))) continue;
        uint32_t pad = pads_bank0_hw->io[pin];
        uint32_t io = io_bank0_hw->io[pin].status;
        if (gpio_get_function(pin) != GPIO_FUNC_SIO || gpio_get_dir(pin) != GPIO_IN ||
            !(pad & PADS_BANK0_GPIO0_IE_BITS) || (pad & PADS_BANK0_GPIO0_ISO_BITS) ||
            (io & IO_BANK0_GPIO0_STATUS_OETOPAD_BITS)) return false;
    }
    return true;
}

uint32_t __not_in_flash_func(board_data_read)(void) {
    return gpio_get_all() & PROBE_BOARD_DATA_GPIO_MASK;
}

void board_release_external(void) {
    data_prepared = 0;
    data_driven = 0;
    for (unsigned pin = 0; pin <= 28; ++pin) {
        if (pin != PROBE_BUTTON_PIN && pin != PROBE_LED1_PIN && pin != PROBE_LED2_PIN) {
            passive(pin);
        }
    }
}

static void init_led(unsigned pin, int active) {
    passive(pin);
    if (active >= 0) {
        gpio_put(pin, !active);
        gpio_set_dir(pin, GPIO_OUT);
    }
}

static void set_led(unsigned pin, int active, bool enabled) {
    if (active >= 0) {
        gpio_put(pin, enabled ? active : !active);
    }
}

void board_init(void) {
    board_release_external();
    passive(PROBE_BUTTON_PIN);
    if (PROBE_BUTTON_ACTIVE >= 0) {
        gpio_set_pulls(PROBE_BUTTON_PIN, PROBE_BUTTON_ACTIVE == 0, PROBE_BUTTON_ACTIVE == 1);
    }
    init_led(PROBE_LED1_PIN, PROBE_LED1_ACTIVE);
    init_led(PROBE_LED2_PIN, PROBE_LED2_ACTIVE);
}

void board_self_test(uint64_t now) {
    test_until = now + 800000;
}

void board_activity_pulse(uint64_t now) {
    if (!activity_until || now >= activity_until) {
        activity_start = now;
    }
    activity_until = now + 30000;
}

bool __not_in_flash_func(board_led_due)(uint64_t now) {
    return !led_synced || now >= led_next_us;
}

unsigned board_service(uint64_t now, bool connected, bool active, bool stopped) {
    (void)connected;
    if (!led_synced || now >= led_next_us) {
        led_next_us = now + 1000u;
        bool testing = now < test_until;
        bool activity = activity_until && now < activity_until && (((uint32_t)(now - activity_start)) % 60000u) < 30000u;
        bool next_led1 = testing ? (((uint32_t)now % 200000u) < 100000u) : active;
        bool next_led2 = testing ? (((uint32_t)now % 200000u) >= 100000u) : (stopped || activity);
        if (!led_synced || next_led1 != led1_state) {
            set_led(PROBE_LED1_PIN, PROBE_LED1_ACTIVE, next_led1);
            led1_state = next_led1;
        }
        if (!led_synced || next_led2 != led2_state) {
            set_led(PROBE_LED2_PIN, PROBE_LED2_ACTIVE, next_led2);
            led2_state = next_led2;
        }
        led_synced = true;
    }
    if (PROBE_BUTTON_ACTIVE < 0) {
        return BOARD_NONE;
    }
    bool raw = gpio_get(PROBE_BUTTON_PIN) == (PROBE_BUTTON_ACTIVE != 0);
    if (raw != sample) {
        sample = raw;
        changed_at = now;
    }
    if (stable != sample && now - changed_at >= 25000) {
        stable = sample;
        if (stable) {
            pressed_at = now;
            long_sent = false;
        } else if (!long_sent) {
            return now - pressed_at >= 1000000 ? BOARD_LONG : BOARD_SHORT;
        }
    }
    if (stable && !long_sent && now - pressed_at >= 1000000) {
        long_sent = true;
        return BOARD_LONG;
    }
    return BOARD_NONE;
}