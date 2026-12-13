#include "hil/devices.h"
#include "board/onboard.h"
#include "hardware/clocks.h"
#include "hardware/gpio.h"
#include "hardware/pwm.h"
#include "hardware/uart.h"
#include "hardware/spi.h"
#include "hardware/sync.h"
#include "pico/time.h"
#include <string.h>

enum { DEVICE_OWNER = 18, TX_SIZE = 64 };
typedef struct {
    uint8_t kind, unit, bits, format, pins[4], count;
    uint16_t top, head, pending, tx[TX_SIZE];
    uint32_t rate, applied;
    uint64_t last_change;
    module_device *io;
} device;

static struct {
    device items[4];
    module_device buffers[4];
    uint32_t mask, prepared;
    unsigned count;
    bool routed;
} devices;

static unsigned uart_unit(unsigned pin) { return pin >= 4 && pin < 12; }
static uart_inst_t *uart_for(const device *d) { return d->unit ? uart1 : uart0; }
static spi_inst_t *spi_for(const device *d) { return d->unit ? spi1 : spi0; }

static bool init_device(device *d) {
    module_device *io = d->io;
    io->kind = d->kind;
    io->writable = TX_SIZE;
    if (d->kind == MODULE_UART) {
        uart_inst_t *uart = uart_for(d);
        // An unmapped PL011 RX reads low. Route the admitted input before
        // enabling the receiver so the first idle interval is not a frame.
        unsigned rx = d->pins[0];
        gpio_set_function(rx,rx&2 ? GPIO_FUNC_UART_AUX : GPIO_FUNC_UART);
        devices.prepared |= 1u << rx;
        io->rate = uart_init(uart, d->rate);
        if (!io->rate) return false;
        uart_set_format(uart, d->bits, 1 + d->format/3, (uart_parity_t)(d->format%3));
        uart_get_hw(uart)->dmacr = 0;
    } else if (d->kind == MODULE_PWM) {
        uint32_t clock = clock_get_hz(clk_sys);
        uint32_t cycles = clock / d->rate;
        uint32_t div = (cycles + 65534u) / 65535u;
        if (!div || div > 255) return false;
        d->top = (uint16_t)(cycles/div);
        pwm_config cfg = pwm_get_default_config();
        pwm_config_set_clkdiv_int(&cfg,div);
        pwm_config_set_wrap(&cfg,d->top-1);
        pwm_config_set_output_polarity(&cfg,d->format,d->format);
        pwm_init(d->unit,&cfg,false);
        io->rate = clock / (d->top * div);
        io->writable = 0;
    } else {
        spi_inst_t *spi = spi_for(d);
        io->rate = spi_init(spi,d->rate);
        spi_set_format(spi,d->bits,(spi_cpol_t)(d->format>>1),(spi_cpha_t)(d->format&1),SPI_MSB_FIRST);
        if (d->kind == MODULE_SPI_PERIPHERAL) {
            spi_set_slave(spi,true);
            io->rate = 0; // external clock
        }
        spi_get_hw(spi)->dmacr = 0;
    }
    return true;
}

uint16_t module_devices_start(probe_session *s, const uint8_t *manifest, const probe_hil_route *route) {
    unsigned count = manifest[55] >> 4;
    if (!count || count > 4 || devices.count || s->mode != PROBE_COOPERATIVE) return STATUS_DENIED;
    if (!route || route->port_count != manifest[52]) return STATUS_INVALID;
    memset(&devices,0,sizeof devices);
    probe_claim claims[4];
    const uint8_t *descriptor = manifest + probe_get32(manifest+60) - count*16;
    uint32_t mask = 0;
    uint32_t features = 0;
    for (unsigned i=0; i<count; ++i,descriptor+=16) {
        device *d = &devices.items[i];
        d->kind = descriptor[0];
        d->bits = descriptor[1];
        d->format = descriptor[2];
        d->rate = probe_get32(descriptor+4);
        d->io = &devices.buffers[i];
        for (unsigned j=0;j<4 && descriptor[8+j]!=255;++j) {
            unsigned endpoint = descriptor[8+j];
            if (endpoint >= route->port_count) return STATUS_INVALID;
            unsigned pin = route->endpoint_gpio[endpoint];
            d->pins[d->count++] = pin;
            mask |= 1u << pin;
        }
        const uint8_t *p = d->pins;
        probe_resource_kind kind;
        if (d->kind == MODULE_UART) {
            if (!(p[0]&1) || (p[1]&1) || uart_unit(p[0]) != uart_unit(p[1])) return STATUS_INVALID;
            kind = RES_UART;
            d->unit = uart_unit(p[0]);
            features |= MODULE_HAS_UART;
        } else if (d->kind == MODULE_PWM) {
            kind = RES_PWM;
            d->unit = pwm_gpio_to_slice_num(p[0]);
            features |= MODULE_HAS_PWM;
        } else {
            static const unsigned offsets[] = {0,3,2,1};
            d->unit = p[0] >> 3;
            for (unsigned j=0;j<d->count;++j)
                if ((p[j]&3) != offsets[j] || (p[j]>>3) != d->unit) return STATUS_INVALID;
            kind = RES_SPI;
            features |= MODULE_HAS_SPI;
        }
        for (unsigned j=0;j<i;++j)
            if (claims[j].kind==kind && claims[j].index==d->unit) return STATUS_CONFLICT;
        claims[i] = (probe_claim){kind,d->unit,true};
    }
    if (!probe_claim_resources(&s->resources,DEVICE_OWNER,claims,count)) return STATUS_CONFLICT;
    devices.mask = mask;
    for (unsigned i=0;i<count;++i) {
        ++devices.count;
        if (!init_device(&devices.items[i])) {
            module_devices_stop(&s->resources);
            return STATUS_DENIED;
        }
    }
    instance.services.features |= features;
    instance.context.devices = devices.buffers;
    instance.context.device_count = count;
    return 0;
}

void module_devices_stop(probe_resources *resources) {
    if (!devices.count) return;
    if (devices.routed || devices.prepared)
        board_data_release(devices.routed ? devices.mask : devices.prepared);
    for (unsigned i=0;i<devices.count;++i) {
        device *d = &devices.items[i];
        if (d->kind == MODULE_UART) uart_deinit(uart_for(d));
        else if (d->kind == MODULE_PWM) {
            pwm_set_enabled(d->unit,false);
            pwm_set_both_levels(d->unit,0,0);
        } else spi_deinit(spi_for(d));
    }
    probe_release_resources(resources,DEVICE_OWNER);
    memset(&devices,0,sizeof devices);
}

// Called inside the receiver-validated publication critical section.
// No peripheral is routed to a pad during installation or admission.
bool module_devices_publish(uint32_t mask, uint32_t levels) {
    if (levels & devices.mask) return false;
    uint32_t gpio = mask & ~devices.mask;
    if (gpio && !board_data_drive(gpio,levels)) return false;
    if (!devices.count) return true;
    uint32_t enable = 0;
    for (unsigned i=0;i<devices.count;++i) {
        device *d = &devices.items[i];
        if (d->kind == MODULE_PWM) {
            if (!devices.routed || d->applied != d->io->duty) {
                d->applied = d->io->duty;
                d->last_change = time_us_64();
            }
            pwm_set_chan_level(d->unit,pwm_gpio_to_channel(d->pins[0]),d->top*d->io->duty/10000u);
            enable |= 1u << d->unit;
        }
        if (!devices.routed) {
            for (unsigned j=0;j<d->count;++j) {
                unsigned p = d->pins[j];
                if (devices.prepared & (1u<<p)) continue;
                gpio_set_function(p,d->kind == MODULE_PWM ? GPIO_FUNC_PWM :
                    d->kind == MODULE_UART ? (p&2 ? GPIO_FUNC_UART_AUX : GPIO_FUNC_UART) : GPIO_FUNC_SPI);
            }
        }
    }
    if (!devices.routed && enable) hw_set_bits(&pwm_hw->en,enable);
    devices.routed = true;
    return true;
}

bool module_devices_submit(void) {
    for (unsigned i=0;i<devices.count;++i) {
        device *d = &devices.items[i];
        module_device *io = d->io;
        if (io->tx_count > 32 || io->tx_count > (unsigned)TX_SIZE - d->pending || io->duty > 10000 ||
            (d->kind == MODULE_PWM && io->tx_count)) return false;
        for (unsigned j=0;j<io->tx_count;++j) {
            if (io->tx[j] >= (1u << d->bits)) return false;
            d->tx[(d->head + d->pending++) % TX_SIZE] = io->tx[j];
        }
        io->rx_count = io->tx_count = 0;
        io->writable = d->kind == MODULE_PWM ? 0 : TX_SIZE - d->pending;
    }
    return true;
}

void module_devices_poll(void) {
    if (!devices.routed) return;
    for (unsigned i=0;i<devices.count;++i) {
        device *d = &devices.items[i];
        if (d->kind == MODULE_PWM) continue;
        module_device *io = d->io;
        uart_inst_t *uart = d->kind == MODULE_UART ? uart_for(d) : NULL;
        spi_inst_t *spi = uart ? NULL : spi_for(d);
        if (spi && (spi_get_hw(spi)->ris & SPI_SSPRIS_RORRIS_BITS)) {
            io->errors |= MODULE_RX_OVERRUN;
            spi_get_hw(spi)->icr = SPI_SSPICR_RORIC_BITS;
        }
        for (unsigned n=0;n<32;++n) {
            if (!(uart ? uart_is_readable(uart) : spi_is_readable(spi))) break;
            uint32_t data = uart ? uart_get_hw(uart)->dr : spi_get_hw(spi)->dr;
            if (uart) io->errors |= (data >> 8) & 15;
            io->last_rx_us = time_us_64();
            if (io->rx_count < 32) io->rx[io->rx_count++] = data & ((1u<<d->bits)-1);
            else io->errors |= MODULE_RX_OVERRUN;
        }
        for (unsigned n=0;n<32 && d->pending;++n) {
            if (!(uart ? uart_is_writable(uart) : spi_is_writable(spi))) break;
            uint16_t word = d->tx[d->head];
            d->head = (d->head+1) % TX_SIZE;
            --d->pending;
            if (uart) uart_get_hw(uart)->dr = word;
            else spi_get_hw(spi)->dr = word;
        }
        io->writable = TX_SIZE - d->pending;
    }
}


// External serial peers must remain idle throughout the handoff. Never
// silently discard queued words or split a chip-select transaction.
bool module_devices_quiesce(module_device_checkpoint *point) {
    if (!devices.routed) return false;
    uint32_t slices = 0;
    for (unsigned i=0;i<devices.count;++i) {
        device *d = &devices.items[i];
        module_device *io = d->io;
        if (d->pending || io->rx_count || io->tx_count) return false;
        point->errors[i] = io->errors;
        point->last_rx_us[i] = io->last_rx_us;
        point->duty[i] = io->duty;
        if (d->kind == MODULE_UART) {
            if (!gpio_get(d->pins[0]) || uart_is_readable(uart_for(d)) ||
                (uart_get_hw(uart_for(d))->fr & UART_UARTFR_BUSY_BITS)) return false;
        } else if (d->kind == MODULE_PWM) {
            if (time_us_64() - d->last_change <= 1000000u/io->rate) return false;
            slices |= 1u << d->unit;
        } else {
            spi_inst_t *spi = spi_for(d);
            if (spi_is_busy(spi) || spi_is_readable(spi) || !(spi_get_hw(spi)->sr & SPI_SSPSR_TFE_BITS) ||
                (d->count == 4 && !gpio_get(d->pins[3]))) return false;
        }
    }
    if (!slices) return true;
    // Freeze only in the inactive part of every cycle, with at least
    // 20 us to wrap. Very fast outputs must first request zero duty.
    uint32_t irq = save_and_disable_interrupts();
    bool safe = true;
    for (unsigned i=0;i<devices.count;++i) {
        device *d = &devices.items[i];
        if (d->kind != MODULE_PWM || !d->applied) continue;
        uint32_t counter = pwm_get_counter(d->unit);
        uint32_t remaining = d->top - counter;
        if (counter < d->top*d->applied/10000u ||
            remaining*1000000ull <= 20ull*d->top*d->io->rate) safe = false;
    }
    if (safe) hw_clear_bits(&pwm_hw->en,slices);
    restore_interrupts(irq);
    return safe;
}

bool module_devices_resume(probe_session *session, const uint8_t *manifest, const probe_hil_route *route,
                           const module_device_checkpoint *point) {
    if (module_devices_start(session,manifest,route)) return false;
    for (unsigned i=0;i<devices.count;++i) {
        device *d = &devices.items[i];
        if ((d->kind == MODULE_UART && !gpio_get(d->pins[0])) ||
            (d->kind == MODULE_SPI_PERIPHERAL && !gpio_get(d->pins[3]))) return false;
        d->io->errors = point->errors[i];
        d->io->last_rx_us = point->last_rx_us[i];
        d->io->duty = point->duty[i];
    }
    return true;
}
