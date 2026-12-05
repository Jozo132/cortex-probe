#include "cortex_emu.h"

#include <assert.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

enum { SRAM = 0x20000000u, GPIOA = 0x40010800u, GPIOB = 0x40010c00u };
enum { RUNTIME = SRAM + 0x100u, SLOT = RUNTIME + 24u };

static void run_until(cortex_emu_t *emu, uint32_t address, uint32_t expected) {
    for (unsigned step = 0; step < 10000; ++step) {
        if (cortex_emu_read32(emu, address) == expected) return;
        assert(cortex_emu_step(emu) != 0);
        assert(!cortex_emu_get_fault_count(emu) && !cortex_emu_is_lockup(emu));
    }
    assert(!"Observer mailbox timed out");
}

static void sample(cortex_emu_t *emu, uint32_t request, uint32_t port_a, uint32_t port_b) {
    cortex_emu_set_gpio_input(emu, 0, port_a);
    cortex_emu_set_gpio_input(emu, 1, port_b);
    cortex_emu_write32(emu, SRAM + 8, request);
    run_until(emu, SRAM + 12, request);
    assert(cortex_emu_read32(emu, SRAM + 16) == port_a);
    assert(cortex_emu_read32(emu, SRAM + 20) == port_b);
}

static void submit(cortex_emu_t *emu, uint32_t sequence, uint32_t operation, uint32_t mask,
                   uint32_t value, uint32_t hold_us, uint32_t cancel) {
    cortex_emu_write32(emu, SLOT + 4, operation);
    cortex_emu_write32(emu, SLOT + 8, mask);
    cortex_emu_write32(emu, SLOT + 12, value);
    cortex_emu_write32(emu, SLOT + 16, hold_us);
    cortex_emu_write32(emu, SLOT + 20, cancel);
    cortex_emu_write32(emu, SLOT, sequence);
}

static void runtime_cases(cortex_emu_t *emu) {
    assert(cortex_emu_read32(emu, RUNTIME) == UINT32_C(0x43505254));
    assert(cortex_emu_read32(emu, RUNTIME + 4) == 1);
    assert(cortex_emu_read32(emu, RUNTIME + 8) == 4);
    assert(cortex_emu_read32(emu, RUNTIME + 12) == 48);
    cortex_emu_set_gpio_input(emu, 0, 0x567);
    cortex_emu_set_gpio_input(emu, 1, 0x241);
    submit(emu, 1, 1, 0, 0, 0, 0);
    run_until(emu, SLOT + 24, 1);
    assert(cortex_emu_read32(emu, SLOT + 28) == 1);
    assert(cortex_emu_read32(emu, SLOT + 40) == 0x567 && cortex_emu_read32(emu, SLOT + 44) == 0x241);
    submit(emu, 2, 2, 0x10000, 0, 100, 0);
    run_until(emu, SLOT + 24, 2);
    assert(cortex_emu_read32(emu, SLOT + 28) == 2);
    submit(emu, 3, 2, 1, 1, 20001, 0);
    run_until(emu, SLOT + 24, 3);
    assert(cortex_emu_read32(emu, SLOT + 28) == 2);
    submit(emu, 4, 2, 1, 1, 100, 4);
    run_until(emu, SLOT + 24, 4);
    assert(cortex_emu_read32(emu, SLOT + 28) == 3);

    const uint32_t ports[] = {GPIOA, GPIOA + 4, GPIOB, GPIOB + 4};
    uint32_t initial[4];
    for (unsigned bank = 0; bank < 4; ++bank) initial[bank] = cortex_emu_read32(emu, ports[bank]);
    for (unsigned channel = 0; channel < 16; ++channel) {
        unsigned pin = channel <= 10 ? channel : channel == 15 ? 0 : channel - 5;
        unsigned bank = (channel <= 10 ? 0 : 2) + pin / 8;
        unsigned shift = 4 * (pin % 8);
        uint32_t configured = (initial[bank] & ~(15u << shift)) | (2u << shift);
        uint32_t odr = (channel <= 10 ? GPIOA : GPIOB) + 12;
        uint32_t mask = UINT32_C(1) << channel;
        for (unsigned level = 0; level < 2; ++level) {
            uint32_t sequence = 5 + 2 * channel + level;
            submit(emu, sequence, 2, mask, level ? mask : 0, 100, 0);
            run_until(emu, ports[bank], configured);
            assert(((cortex_emu_read32(emu, odr) >> pin) & 1u) == level);
            for (unsigned other = 0; other < 4; ++other) {
                assert(cortex_emu_read32(emu, ports[other]) == (other == bank ? configured : initial[other]));
            }
            if (level) cortex_emu_write32(emu, SLOT + 20, sequence);
            run_until(emu, SLOT + 24, sequence);
            assert(cortex_emu_read32(emu, SLOT + 28) == (level ? 3u : 1u));
            assert(cortex_emu_read32(emu, ports[bank]) == initial[bank]);
        }
    }
}

static uint32_t read_word(FILE *input) {
    unsigned char bytes[4];
    assert(fread(bytes, 1, sizeof(bytes), input) == sizeof(bytes));
    return (uint32_t)bytes[0] | ((uint32_t)bytes[1] << 8) | ((uint32_t)bytes[2] << 16) | ((uint32_t)bytes[3] << 24);
}

static uint32_t profile_a_pin_state(cortex_emu_t *emu) {
    uint32_t levels = 0, driven = 0;
    for (unsigned port = 0; port < 2; ++port) {
        uint32_t low = cortex_emu_get_gpio_crl(emu, port), high = cortex_emu_get_gpio_crh(emu, port);
        uint32_t output = cortex_emu_get_gpio_output(emu, port);
        for (unsigned channel = 0; channel < 16; ++channel) {
            if ((channel >= 11) != port) continue;
            unsigned pin = port == 0 ? channel : channel == 15 ? 0 : channel - 5;
            uint32_t mode = ((pin < 8 ? low : high) >> ((pin % 8) * 4)) & 3u;
            if (mode) {
                driven |= 1u << channel;
                if (output & (1u << pin)) levels |= 1u << channel;
            }
        }
    }
    return (driven << 16) | levels;
}

static int replay_mailbox(cortex_emu_t *emu, const char *path) {
    FILE *fixture = fopen(path, "rb");
    assert(fixture && read_word(fixture) == UINT32_C(0x43504433));
    uint32_t cases = read_word(fixture);
    assert(cases && cases <= 4096);
    for (uint32_t index = 0; index < cases; ++index) {
        uint32_t operation = read_word(fixture), mask = read_word(fixture);
        uint32_t value = read_word(fixture), duration = read_word(fixture);
        uint32_t upload = read_word(fixture), offset = read_word(fixture), count = read_word(fixture);
        uint32_t setup = read_word(fixture), pin_mask = read_word(fixture), events = read_word(fixture);
        uint32_t sample_ticks = read_word(fixture);
        assert(operation && operation <= 15 && upload <= 512 && count <= 512 && offset <= 512 - count);
        assert((!setup || setup == 4 || setup == 8 || setup == 11) && events <= 128 && pin_mask <= 0xffffu);
        assert(!sample_ticks || (sample_ticks >= 40 && sample_ticks <= 1024));
        for (uint32_t address = SRAM; address < SRAM + 0x1400; address += 4) cortex_emu_write32(emu, address, 0);
        cortex_emu_reset(emu);
        run_until(emu, RUNTIME, UINT32_C(0x43505254));
        if (setup) {
            submit(emu, 2, setup, 0, 0, 0, 0);
            run_until(emu, SLOT + 24, 2);
        }
        for (uint32_t word = 0; word < upload; ++word) {
            cortex_emu_write32(emu, SRAM + 0x400 + 4 * word, read_word(fixture));
        }
        uint32_t schedule[128][2];
        for (uint32_t event = 0; event < events; ++event) {
            schedule[event][0] = read_word(fixture);
            schedule[event][1] = read_word(fixture);
        }
        if (events) {
            uint32_t initial = schedule[0][1] & pin_mask;
            if (operation == 9 && setup == 8) cortex_emu_set_adc_channel_value(emu, mask & 31u, initial ? 4095u : 0u);
            cortex_emu_set_gpio_input(emu, 0, initial & 0x7ffu);
            cortex_emu_set_gpio_input(emu, 1, ((initial >> 5) & 0x3c0u) | (initial >> 15));
        }
        uint32_t sequence = index + 3;
        submit(emu, sequence, operation, mask, value, duration, 0);
        uint64_t start = cortex_emu_get_total_cycles(emu);
        uint32_t event = 0;
        uint32_t samples[6000], sampled = 0;
        while (cortex_emu_read32(emu, SLOT + 24) != sequence) {
            uint64_t now = cortex_emu_get_total_cycles(emu);
            if (now < start || now - start >= 240000) break;
            uint64_t elapsed = now - start;
            while (event < events && schedule[event][0] <= elapsed) {
                uint32_t pins = schedule[event++][1] & pin_mask;
                if (operation == 9 && setup == 8) cortex_emu_set_adc_channel_value(emu, mask & 31u, pins ? 4095u : 0u);
                cortex_emu_set_gpio_input(emu, 0, pins & 0x7ffu);
                cortex_emu_set_gpio_input(emu, 1, ((pins >> 5) & 0x3c0u) | (pins >> 15));
            }
            if (sample_ticks && elapsed >= sampled * sample_ticks) samples[sampled++] = profile_a_pin_state(emu);
            if (!cortex_emu_step(emu) || cortex_emu_get_fault_count(emu) || cortex_emu_is_lockup(emu)) break;
        }
        unsigned complete = cortex_emu_read32(emu, SLOT + 24) == sequence;
        printf("%u %u %u %u %u", index, complete, cortex_emu_read32(emu, SLOT + 28),
               cortex_emu_read32(emu, SLOT + 32), cortex_emu_read32(emu, SLOT + 36));
        for (uint32_t word = 0; word < count; ++word) {
            printf(" %u", cortex_emu_read32(emu, SRAM + 0xc00 + 4 * (offset + word)));
        }
        if (sample_ticks) {
            printf(" %u", profile_a_pin_state(emu));
            for (uint32_t sample = 0; sample < sampled; ++sample) printf(" %u", samples[sample]);
        }
        putchar('\n');
    }
    assert(fgetc(fixture) == EOF && !ferror(fixture) && fclose(fixture) == 0);
    return 0;
}

static int replay_alu(cortex_emu_t *emu, const char *path) {
    FILE *fixture = fopen(path, "rb");
    assert(fixture && read_word(fixture) == UINT32_C(0x4350414c));
    unsigned mismatches = 0, cases = 0;
    for (uint32_t operation = 0; operation < 8; ++operation) {
        uint32_t count = read_word(fixture);
        assert(count && count <= 128);
        uint32_t expected[256];
        for (uint32_t index = 0; index < count; ++index) {
            uint32_t offset = 8 * index;
            cortex_emu_write32(emu, SRAM + 0x400 + offset, read_word(fixture));
            cortex_emu_write32(emu, SRAM + 0x404 + offset, read_word(fixture));
            expected[2 * index] = read_word(fixture);
            expected[2 * index + 1] = read_word(fixture);
        }
        uint32_t sequence = operation + 1;
        submit(emu, sequence, 15, operation, count, 0, 0);
        run_until(emu, SLOT + 24, sequence);
        assert(cortex_emu_read32(emu, SLOT + 28) == 1);
        for (uint32_t index = 0; index < count; ++index) {
            uint32_t result = cortex_emu_read32(emu, SRAM + 0xc00 + 8 * index);
            uint32_t flags = cortex_emu_read32(emu, SRAM + 0xc04 + 8 * index);
            ++cases;
            if (result != expected[2 * index] || flags != expected[2 * index + 1]) {
                if (mismatches < 8) {
                    fprintf(stderr, "ALU %u case %u: silicon %08x/%08x, emulator %08x/%08x\n", operation, index,
                            expected[2 * index], expected[2 * index + 1], result, flags);
                }
                ++mismatches;
            }
        }
    }
    assert(fgetc(fixture) == EOF && !ferror(fixture) && fclose(fixture) == 0);
    printf("STM32F103 ALU replay: %u cases, %u mismatches\n", cases, mismatches);
    return mismatches != 0;
}

int main(int argc, char **argv) {
    assert(argc == 2 || argc == 3 || (argc == 4 && !strcmp(argv[2], "--mailbox")));
    FILE *image = fopen(argv[1], "rb");
    assert(image);
    cortex_emu_t *emu = cortex_emu_create();
    assert(emu);
    cortex_emu_configure(emu, CORTEX_EMU_CORE_M3, 0x08000000u, 65536, SRAM, 20480, 8000000);
    if (argc >= 3) {
        assert(cortex_emu_set_device(emu, CORTEX_EMU_DEVICE_STM32F103) == 0);
        assert(cortex_emu_load_device_profile(emu) == 0);
    }
    unsigned char bytes[4];
    uint32_t offset = 0;
    size_t count;
    while ((count = fread(bytes, 1, sizeof(bytes), image)) != 0) {
        assert(offset < 65536 && count == sizeof(bytes));
        uint32_t word = (uint32_t)bytes[0] | ((uint32_t)bytes[1] << 8) | ((uint32_t)bytes[2] << 16) | ((uint32_t)bytes[3] << 24);
        cortex_emu_load_flash(emu, offset, word);
        offset += 4;
    }
    assert(!ferror(image) && fclose(image) == 0);
    cortex_emu_reset(emu);
    if (argc == 4) {
        int result = replay_mailbox(emu, argv[3]);
        cortex_emu_destroy(emu);
        return result;
    }
    if (argc == 3) {
        run_until(emu, RUNTIME, UINT32_C(0x43505254));
        int result = replay_alu(emu, argv[2]);
        cortex_emu_destroy(emu);
        return result;
    }
    cortex_emu_write32(emu, GPIOA + 4, UINT32_C(0x87654321));
    cortex_emu_write32(emu, GPIOB, UINT32_C(0x12345678));
    cortex_emu_write32(emu, GPIOB + 4, UINT32_C(0x87654321));
    run_until(emu, SRAM, UINT32_C(0x4350504f));
    assert(cortex_emu_read32(emu, SRAM + 4) == 1);
    assert(cortex_emu_read32(emu, GPIOA) == UINT32_C(0x44444444));
    assert(cortex_emu_read32(emu, GPIOA + 4) == UINT32_C(0x87654444));
    assert(cortex_emu_read32(emu, GPIOB) == UINT32_C(0x44345674));
    assert(cortex_emu_read32(emu, GPIOB + 4) == UINT32_C(0x87654344));
    uint32_t request = 1;
    sample(emu, request++, 0, 0);
    for (unsigned pin = 0; pin <= 10; ++pin) sample(emu, request++, UINT32_C(1) << pin, 0);
    for (unsigned pin = 6; pin <= 9; ++pin) sample(emu, request++, 0, UINT32_C(1) << pin);
    sample(emu, request++, 0, 1);
    sample(emu, request++, 0x7ff, 0x3c1);
    cortex_emu_set_gpio_input(emu, 0, 0);
    cortex_emu_set_gpio_input(emu, 1, 0);
    for (unsigned step = 0; step < 100; ++step) assert(cortex_emu_step(emu) != 0);
    assert(cortex_emu_read32(emu, SRAM + 16) == 0x7ff && cortex_emu_read32(emu, SRAM + 20) == 0x3c1);
    sample(emu, request, 0, 0);
    runtime_cases(emu);
    cortex_emu_destroy(emu);
    puts("Synthetic observer and target runtime tests passed");
    return 0;
}