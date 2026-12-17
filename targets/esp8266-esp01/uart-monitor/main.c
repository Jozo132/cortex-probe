#include <stdint.h>

#define REG(address) (*(volatile uint32_t *)(address))
#define UART_FIFO REG(0x60000000u)
#define UART_STATUS REG(0x6000001cu)
#define UART_DIVIDER REG(0x60000014u)
#define WDT_CONTROL REG(0x60000900u)
#define WDT_RELOAD REG(0x60000904u)
#define WDT_FEED REG(0x60000914u)

enum { PAYLOAD_BYTES = 1024, LINE_BYTES = 2 * PAYLOAD_BYTES + 16 };
extern uint32_t _bss_start[], _bss_end[], _payload[];
static char line[LINE_BYTES];
static unsigned loaded;

#ifdef MONITOR_WIFI
extern void monitor_serial_put(char c);
extern void monitor_before_run(void);
extern int monitor_wifi_command(const char *command);
static void put(char c) { monitor_serial_put(c); }
#else
static void put(char c) {
    while (((UART_STATUS >> 16) & 255u) >= 120u) WDT_FEED = 0x73;
    UART_FIFO = (uint8_t)c;
}

#endif

static void print(const char *text) {
    while (*text) put(*text++);
}

static void hex32(uint32_t value) {
    static const char digits[] = "0123456789abcdef";
    for (int shift = 28; shift >= 0; shift -= 4) put(digits[(value >> shift) & 15u]);
}

static int nibble(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

static int read_hex(const char **cursor, uint32_t *value) {
    uint32_t n = 0;
    for (unsigned i = 0; i < 8; ++i) {
        int digit = nibble(**cursor);
        if (digit < 0) return 0;
        ++*cursor;
        n = (n << 4) | (unsigned)digit;
    }
    *value = n;
    return 1;
}

static int load(const char *p) {
    uint32_t expected;
    if (!read_hex(&p, &expected) || *p++ != ' ') return 0;
    unsigned chars = 0;
    uint32_t crc = 0xffffffffu;
    while (p[chars]) {
        int hi = nibble(p[chars++]);
        int lo = nibble(p[chars]);
        if (hi < 0 || lo < 0 || chars >= PAYLOAD_BYTES * 2) return 0;
        ++chars;
        crc ^= (unsigned)(hi * 16 + lo);
        for (unsigned bit = 0; bit < 8; ++bit)
            crc = (crc >> 1) ^ ((crc & 1u) ? 0xedb88320u : 0u);
    }
    if (!chars || (chars & 7u) || (~crc != expected)) return 0;
    /* ESP8266 instruction RAM is written using aligned words. */
    volatile uint32_t *iram = _payload;
    for (unsigned i = 0; i < PAYLOAD_BYTES / 4; ++i) {
        uint32_t word = 0;
        if (i < chars / 8) {
            for (unsigned b = 0; b < 4; ++b) {
                unsigned byte = (unsigned)nibble(*p++) << 4;
                byte |= (unsigned)nibble(*p++);
                word |= byte << (8 * b);
            }
        }
        iram[i] = word;
    }
    __asm__ volatile ("memw; isync" ::: "memory");
    loaded = chars / 2;
    return 1;
}

static uint32_t cycles(void) {
    uint32_t count;
    __asm__ volatile ("rsr.ccount %0" : "=a"(count) :: "memory");
    return count;
}

static void run(const char *p) {
    uint32_t args[4];
    for (unsigned i = 0; i < 4; ++i) {
        if (!read_hex(&p, &args[i]) || *p != (i == 3 ? '\0' : ' ')) {
            print("ERR args\r\n");
            return;
        }
        if (i != 3) ++p;
    }
#ifdef MONITOR_WIFI
    if (!loaded) {
#else
    if (!loaded || WDT_CONTROL != 0x39u || WDT_RELOAD != 11u) {
#endif
        print("ERR unarmed\r\n");
        return;
    }
    print("RUN\r\n");
#ifdef MONITOR_WIFI
    monitor_before_run();
#else
    while ((UART_STATUS >> 16) & 255u) WDT_FEED = 0x73;
    WDT_FEED = 0x73;
#endif
    __asm__ volatile ("memw" ::: "memory");
    typedef uint32_t (*payload_fn)(uint32_t, uint32_t, uint32_t, uint32_t);
    payload_fn entry = (payload_fn)(uintptr_t)_payload;
    uint32_t start = cycles();
    uint32_t value = entry(args[0], args[1], args[2], args[3]);
    uint32_t elapsed = cycles() - start;
#ifndef MONITOR_WIFI
    WDT_FEED = 0x73;
#endif
    print("OK ");
    hex32(value);
    put(' ');
    hex32(elapsed);
    print("\r\n");
}

#ifndef MONITOR_WIFI
extern uint32_t monitor_test_gpio(void);
extern uint32_t monitor_test_timer(unsigned divisor);
extern uint32_t monitor_test_dma(void);
extern uint32_t monitor_test_frc2(void);

extern uint32_t monitor_gpio_pulse(unsigned gpio, uint32_t cycles);
extern uint32_t monitor_test_mux(unsigned gpio, unsigned selector);
extern uint32_t monitor_test_uart_tx(unsigned byte, unsigned count, unsigned backup);
extern uint32_t monitor_test_storage(unsigned rtc, uint32_t value);
extern uint32_t monitor_test_hspi(unsigned bits, uint32_t value);
extern uint32_t monitor_timer_window(unsigned divisor, uint32_t ticks);
extern uint32_t monitor_dma_window(unsigned size, uint32_t seed, unsigned route_ws);

static void peripheral_sweep(const char *args) {
    char operation = *args++;
    uint32_t a, b;
    if (*args++ != ' ' || !read_hex(&args, &a) || *args++ != ' ' || !read_hex(&args, &b) || *args) {
        print("ERR sweep-args\r\n");
        return;
    }
    WDT_FEED = 0x73;
    uint32_t value;
    switch (operation) {
        case 'G': value = monitor_gpio_pulse(a, b); break;
        case 'M': value = monitor_test_mux(a, b); break;
        case 'U': value = monitor_test_uart_tx(a, b, 0); break;
        case 'B': value = monitor_test_uart_tx(a, b, 1); break;
        case 'S': value = monitor_test_storage(a, b); break;
        case 'H': value = monitor_test_hspi(a, b); break;
        case 'T': value = monitor_timer_window(a, b); break;
        case 'D': value = monitor_dma_window(a, b, 0); break;
        case 'I': value = monitor_dma_window(a, b, 1); break;
        default: print("ERR sweep-op\r\n"); return;
    }
    print("SWEEP ");
    hex32(value);
    print("\r\n");
}

static void peripheral_test(char test) {
    WDT_FEED = 0x73;
    uint32_t result;
    switch (test) {
        case 'G': result = monitor_test_gpio(); break;
        case 'F': result = monitor_test_timer(0); break;
        case 'T': result = monitor_test_timer(1); break;
        case 'S': result = monitor_test_timer(2); break;
        case 'C': result = monitor_test_frc2(); break;
        case 'D': result = monitor_test_dma(); break;
        default: print("ERR test\r\n"); return;
    }
    print("TEST ");
    put(test);
    put(' ');
    hex32(result);
    print("\r\n");
}

#endif

void monitor_byte(char c) {
    static unsigned used;
    static int overflow;
    if (c == '\r') return;
    if (c != '\n') {
        if (!c || used == sizeof line - 1) overflow = 1;
        else if (!overflow) line[used++] = c;
        return;
    }
    line[used] = '\0';
    if (overflow) print("ERR line\r\n");
    else if (line[0] == 'I' && used == 1) {
        print("INFO 1 ");
        hex32((uint32_t)(uintptr_t)_payload);
        put(' ');
        hex32(loaded);
        print("\r\n");
    } else if (line[0] == 'L' && line[1] == ' ') {
        if (load(line + 2)) print("OK load\r\n");
        else print("ERR image\r\n");
    } else if (line[0] == 'R' && line[1] == ' ') run(line + 2);
#ifdef MONITOR_WIFI
    else if (line[0] == 'W' && line[1] == ' ' && monitor_wifi_command(line + 2)) { }
#else
    else if (used == 3 && line[0] == 'T' && line[1] == ' ') peripheral_test(line[2]);
    else if (used == 21 && line[0] == 'F' && line[1] == ' ') peripheral_sweep(line + 2);
#endif
    else if (used) print("ERR command\r\n");
    used = 0;
    overflow = 0;
    /* The join command may contain a temporary passphrase. */
    for (volatile char *p = line; p < line + sizeof line; ++p) *p = 0;
}

#ifndef MONITOR_WIFI
void app_main(void) {
    for (volatile uint32_t *p = _bss_start; p < _bss_end; ++p) *p = 0;
    /* Single-stage reset with a nominal 2^27 CPU-cycle timeout. */
    WDT_CONTROL = 0x38;
    WDT_RELOAD = 11;
    WDT_CONTROL = 0x39;
    WDT_FEED = 0x73;
    /* Keep monitor baud independent of the ROM loader's autobaud state.
       The ESP-01 fixture uses a 26 MHz crystal and the ROM clock setup. */
    while ((UART_STATUS >> 16) & 255u) WDT_FEED = 0x73;
    UART_DIVIDER = (52000000u + 115200u / 2u) / 115200u;
    print("\r\nESP01-MON 1\r\n");
    for (;;) {
        WDT_FEED = 0x73;
        if (UART_STATUS & 255u) monitor_byte((char)UART_FIFO);
    }
}
#endif
