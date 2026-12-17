#include <Arduino.h>
#include <ESP8266WiFi.h>
extern "C" {
#include <ping.h>
void monitor_byte(char c);
void monitor_serial_put(char c) { Serial.write(c); }
void monitor_before_run() { Serial.flush(); ESP.wdtFeed(); }
}

static void hexText(const String &value) {
    static const char digits[] = "0123456789abcdef";
    for (unsigned i = 0; i < value.length(); ++i) {
        uint8_t c = value[i];
        Serial.write(digits[c >> 4]);
        Serial.write(digits[c & 15]);
    }
}

static int nibble(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    return -1;
}

static bool decode(const char *&p, char *out, size_t capacity) {
    size_t size = 0;
    while (*p && *p != ' ') {
        const int hi = nibble(*p++);
        if (hi < 0 || !*p || size + 1 >= capacity) return false;
        const int lo = nibble(*p++);
        if (lo < 0 || !(hi || lo)) return false;
        out[size++] = char(hi * 16 + lo);
    }
    out[size] = '\0';
    return size != 0;
}

static void scan() {
    const int count = WiFi.scanNetworks(false, true);
    if (count < 0) {
        Serial.println("ERR scan");
        return;
    }
    for (int i = 0; i < count; ++i) {
        Serial.printf("AP %d %d %u %s ", WiFi.channel(i), WiFi.RSSI(i), WiFi.encryptionType(i),
                      WiFi.BSSIDstr(i).c_str());
        hexText(WiFi.SSID(i));
        Serial.println();
    }
    WiFi.scanDelete();
    Serial.printf("OK scan %d\r\n", count);
}

static void join(const char *p) {
    char ssid[33] = {}, passphrase[65] = {};
    const bool valid = decode(p, ssid, sizeof ssid) && *p == ' ' && (++p, decode(p, passphrase, sizeof passphrase)) && !*p;
    if (valid) WiFi.begin(ssid, passphrase);
    for (volatile char *byte = passphrase; byte < passphrase + sizeof passphrase; ++byte) *byte = 0;
    if (!valid) {
        Serial.println("ERR join-args");
        return;
    }
    const uint32_t start = millis();
    while (WiFi.status() != WL_CONNECTED && millis() - start < 20000u) delay(50);
    if (WiFi.status() == WL_CONNECTED && WiFi.gatewayIP() != IPAddress(0, 0, 0, 0)) {
        Serial.printf("OK join %s %s\r\n", WiFi.localIP().toString().c_str(), WiFi.gatewayIP().toString().c_str());
    } else {
        const int status = WiFi.status();
        WiFi.disconnect();
        Serial.printf("ERR join %d\r\n", status);
    }
}

static ping_option options;
static bool pingPending;
static unsigned replies;
static unsigned lastRtt;
static void received(void *, void *data) {
    const auto *response = static_cast<const ping_resp *>(data);
    if (response->ping_err == 0 && response->bytes) {
        ++replies;
        lastRtt = response->resp_time;
    }
}

static void finished(void *, void *) {
    pingPending = false;
}

static void pingGateway() {
    IPAddress gateway = WiFi.gatewayIP();
    if (WiFi.status() != WL_CONNECTED || gateway == IPAddress(0, 0, 0, 0)) {
        Serial.println("ERR no-gateway");
        return;
    }
    if (pingPending) {
        Serial.println("ERR ping-busy");
        return;
    }
    replies = lastRtt = 0;
    options = {};
    options.ip = static_cast<uint32_t>(gateway);
    options.count = 3;
    ping_regist_recv(&options, received);
    ping_regist_sent(&options, finished);
    pingPending = ping_start(&options);
    if (!pingPending) {
        Serial.println("ERR ping-start");
        return;
    }
    const uint32_t start = millis();
    while (pingPending && millis() - start < 10000u) delay(10);
    if (!pingPending && replies) Serial.printf("OK ping %s %u %u\r\n", gateway.toString().c_str(), replies, lastRtt);
    else Serial.printf("ERR ping %s %u\r\n", gateway.toString().c_str(), replies);
}

extern "C" int monitor_wifi_command(const char *command) {
    if (!strcmp(command, "SCAN")) scan();
    else if (!strncmp(command, "JOIN ", 5)) join(command + 5);
    else if (!strcmp(command, "PING")) pingGateway();
    else return 0;
    return 1;
}

void setup() {
    Serial.setRxBufferSize(2048);
    Serial.begin(115200);
    WiFi.persistent(false);
    WiFi.mode(WIFI_STA);
    WiFi.setAutoReconnect(false);
    WiFi.disconnect();
    Serial.println("\r\nESP01-MON 1 WIFI");
}

void loop() {
    for (unsigned i = 0; i < 128 && Serial.available(); ++i) monitor_byte(static_cast<char>(Serial.read()));
    delay(0);
}
