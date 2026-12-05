import assert from "node:assert/strict";

export const GENERATOR_VERSION = "1.0.0";

export const GAF_OP = Object.freeze({
    NOP: 0,
    GPIO_MODE: 1,
    GPIO_LOCK: 2,
    EXTI_ROUTE: 3,
    TIM_OC: 4,
    TIM_IC_ETR: 5,
    USART_TX_CK: 6,
    USART_RX_RTS: 7,
    SPI1_XFER: 8,
    I2C1_PROBE: 9,
    ADC_SCAN_DMA: 10,
    RCC_MCO: 11
});

export function nextSeed(state) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
}

export function shuffle(items, seed) {
    const out = items.slice();
    let s = seed >>> 0 || 1;
    for (let i = out.length - 1; i > 0; --i) {
        s = nextSeed(s);
        const j = s % (i + 1);
        [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
}

function makeCase({ id, routeId, suite, phase, boundary, op, route, p0 = 0, p1 = 0, p2 = 0, p3 = 0,
    expectMask = 0, seed = 0, probeCapture = null, probeDrive = null, meta = {} }) {
    assert.ok((expectMask & ~0xffff) === 0, `Case ${id} exceeds D0-D15 HIL ownership mask`);
    if (probeCapture) assert.ok((probeCapture.mask & ~0xffff) === 0 && probeCapture.hz >= 10000 && probeCapture.hz <= 20000000);
    if (probeDrive) {
        assert.ok((probeDrive.mask & ~0xffff) === 0 && probeDrive.values.length > 0);
        assert.ok(phase.startsWith("locked-"), `Case ${id} requires locked target inputs before probe drive`);
    }
    return {
        id, routeId, suite, phase, boundary,
        op, route: route >>> 0, p0: p0 >>> 0, p1: p1 >>> 0, p2: p2 >>> 0, p3: p3 >>> 0,
        expectMask: expectMask >>> 0, seed: seed >>> 0,
        probeCapture, probeDrive, meta
    };
}

export function generateCampaign({ seed = 0x20261205, mode = "full", caseId = null } = {}) {
    assert.ok(Number.isInteger(seed) && seed > 0 && seed <= 0xffffffff, "Seed must be a nonzero uint32");
    assert.ok(["smoke", "full", "held-out"].includes(mode), "Mode must be smoke, full, or held-out");
    let rng = seed >>> 0;
    const rand = () => (rng = nextSeed(rng));
    const cases = [];
    const smoke = mode === "smoke";

    /* ── 1. GPIO Modes (Unlocked, target drives / internal pulls / OD / PP / BSRR-BRR) ── */
    const gpioChannels = smoke ? [0, 7, 11, 15] : Array.from({ length: 16 }, (_, i) => i);
    for (const ch of gpioChannels) {
        const mask = 1 << ch;
        cases.push(makeCase({
            id: `gpio-pp-low-D${ch}`, routeId: "GPIO.OUTPUT_PP.ALL16", suite: "gpio-modes",
            phase: "unlocked-fast", boundary: true, op: GAF_OP.GPIO_MODE, route: mask,
            p0: 0x2, p1: 0, p2: 1, p3: 0, expectMask: mask, seed, meta: { mode: "PP-2MHz", level: 0, bsrr: true }
        }));
        cases.push(makeCase({
            id: `gpio-pp-high-D${ch}`, routeId: "GPIO.OUTPUT_PP.ALL16", suite: "gpio-modes",
            phase: "unlocked-fast", boundary: true, op: GAF_OP.GPIO_MODE, route: mask,
            p0: 0x2, p1: mask, p2: 1, p3: 0, expectMask: mask, seed, meta: { mode: "PP-2MHz", level: 1, bsrr: true }
        }));
        cases.push(makeCase({
            id: `gpio-od-low-D${ch}`, routeId: "GPIO.OUTPUT_OD.ALL16", suite: "gpio-modes",
            phase: "unlocked-fast", boundary: true, op: GAF_OP.GPIO_MODE, route: mask,
            p0: 0x6, p1: 0, p2: 0, p3: 0, expectMask: mask, seed, meta: { mode: "OD-2MHz", level: 0 }
        }));
        cases.push(makeCase({
            id: `gpio-od-rel-D${ch}`, routeId: "GPIO.OUTPUT_OD.ALL16", suite: "gpio-modes",
            phase: "unlocked-fast", boundary: true, op: GAF_OP.GPIO_MODE, route: mask,
            p0: 0x6, p1: mask, p2: 0, p3: 0, expectMask: mask, seed, meta: { mode: "OD-2MHz", level: 1 }
        }));
        cases.push(makeCase({
            id: `gpio-pu-D${ch}`, routeId: "GPIO.INPUT_PULL.ALL16", suite: "gpio-modes",
            phase: "unlocked-fast", boundary: true, op: GAF_OP.GPIO_MODE, route: mask,
            p0: 0x8, p1: mask, p2: 0, p3: 20, expectMask: mask, seed, meta: { mode: "IN-PU", level: 1 }
        }));
        cases.push(makeCase({
            id: `gpio-pd-D${ch}`, routeId: "GPIO.INPUT_PULL.ALL16", suite: "gpio-modes",
            phase: "unlocked-fast", boundary: true, op: GAF_OP.GPIO_MODE, route: mask,
            p0: 0x8, p1: 0, p2: 8, p3: 20, expectMask: mask, seed, meta: { mode: "IN-PD", level: 0 }
        }));
        cases.push(makeCase({
            id: `gpio-analog-idle-D${ch}`, routeId: "GPIO.ANALOG_INPUT.ALL16", suite: "gpio-modes",
            phase: "unlocked-fast", boundary: true, op: GAF_OP.GPIO_MODE, route: mask,
            p0: 0x0, p1: mask, p2: 0, p3: 0, expectMask: mask, seed, meta: { mode: "ANALOG", odr: 1 }
        }));
    }
    /* Probe-observed GPIO PP, OD, PU/PD wire verification */
    for (const [ch, modeCode, odr, label] of [
        [0, 0x2, 1, "pp-high"], [0, 0x2, 0, "pp-low"],
        [0, 0x8, 1, "pu-wire"], [0, 0x8, 0, "pd-wire"],
        [11, 0x6, 0, "od-low-wire"], [15, 0x2, 1, "pb0-pp-high"]
    ]) {
        const mask = 1 << ch;
        cases.push(makeCase({
            id: `gpio-wire-${label}-D${ch}`,
            routeId: modeCode === 0x2 ? "GPIO.OUTPUT_PP.ALL16" : modeCode === 0x6 ? "GPIO.OUTPUT_OD.ALL16" : "GPIO.INPUT_PULL.ALL16",
            suite: "gpio-modes", phase: "unlocked-capture", boundary: true,
            op: GAF_OP.GPIO_MODE, route: mask, p0: modeCode, p1: odr ? mask : 0, p2: (modeCode === 0x8 && !odr) ? 8 : 0, p3: 4000,
            expectMask: mask, seed,
            probeCapture: { hz: 200000, count: 4096, mask },
            meta: { label, expectedLevel: odr }
        }));
    }
    /* Seeded multi-pin GPIO patterns (fast SRAM batch) */
    const seededGpioCount = smoke ? 8 : 48;
    for (let i = 0; i < seededGpioCount; ++i) {
        const s = rand();
        const pat = s & 0xffff;
        const speed = [0x1, 0x2, 0x3][s % 3];
        const usePull = (i % 4) === 3;
        cases.push(makeCase({
            id: `gpio-seeded-${i}`, routeId: usePull ? "GPIO.INPUT_PULL.ALL16" : "GPIO.OUTPUT_PP.ALL16",
            suite: "gpio-modes", phase: "unlocked-fast", boundary: false,
            op: GAF_OP.GPIO_MODE, route: 0xffff, p0: usePull ? 0x8 : speed, p1: pat, p2: usePull ? 8 : 1, p3: usePull ? 20 : 0,
            expectMask: 0xffff, seed: s, meta: { pattern: pat, pull: usePull }
        }));
    }
    /* Unlocked LCKR read check (should NOT reject CRL write yet) */
    cases.push(makeCase({
        id: "gpio-lock-unlocked-check", routeId: "GPIO.LOCK.ALL16", suite: "gpio-modes",
        phase: "unlocked-fast", boundary: true, op: GAF_OP.GPIO_LOCK, route: 0xffff,
        p0: 0, expectMask: 0xffff, seed, meta: { expectLocked: false }
    }));

    /* ── 2. EXTI Software Trigger (SWIER) + PR clear (fast, unlocked) ── */
    for (const line of (smoke ? [0, 6, 9] : [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10])) {
        cases.push(makeCase({
            id: `exti-swier-L${line}`, routeId: "EXTI.PORT_MUX.SHARED", suite: "exti-routing",
            phase: "unlocked-fast", boundary: true, op: GAF_OP.EXTI_ROUTE, route: line,
            p0: 0, p1: 4, p2: 1, p3: 0, expectMask: 0, seed, meta: { line, swier: true }
        }));
    }

    /* ── 3. Timer Output Compare & PWM (all 14 wired timer channels + TIM1 CH1N/CH2N partial remap!) ── */
    const timerChannels = [
        { timer: 1, ch: 1, comp: 0, remap: 0, hil: 8,  routeId: "TIM1.CH1.PA8" },
        { timer: 1, ch: 2, comp: 0, remap: 0, hil: 9,  routeId: "TIM1.CH2.PA9" },
        { timer: 1, ch: 3, comp: 0, remap: 0, hil: 10, routeId: "TIM1.CH3.PA10" },
        { timer: 1, ch: 1, comp: 1, remap: 1, hil: 7,  routeId: "TIM1.CH1N.PA7.PARTIAL" },
        { timer: 1, ch: 2, comp: 1, remap: 1, hil: 15, routeId: "TIM1.CH2N.PB0.PARTIAL" },
        { timer: 2, ch: 1, comp: 0, remap: 0, hil: 0,  routeId: "TIM2.CH1_ETR.PA0" },
        { timer: 2, ch: 2, comp: 0, remap: 0, hil: 1,  routeId: "TIM2.CH2.PA1" },
        { timer: 2, ch: 3, comp: 0, remap: 0, hil: 2,  routeId: "TIM2.CH3.PA2" },
        { timer: 2, ch: 4, comp: 0, remap: 0, hil: 3,  routeId: "TIM2.CH4.PA3" },
        { timer: 3, ch: 1, comp: 0, remap: 0, hil: 6,  routeId: "TIM3.CH1.PA6" },
        { timer: 3, ch: 2, comp: 0, remap: 0, hil: 7,  routeId: "TIM3.CH2.PA7" },
        { timer: 3, ch: 3, comp: 0, remap: 0, hil: 15, routeId: "TIM3.CH3.PB0" },
        { timer: 4, ch: 1, comp: 0, remap: 0, hil: 11, routeId: "TIM4.CH1.PB6" },
        { timer: 4, ch: 2, comp: 0, remap: 0, hil: 12, routeId: "TIM4.CH2.PB7" },
        { timer: 4, ch: 3, comp: 0, remap: 0, hil: 13, routeId: "TIM4.CH3.PB8" },
        { timer: 4, ch: 4, comp: 0, remap: 0, hil: 14, routeId: "TIM4.CH4.PB9" }
    ];
    for (const tc of timerChannels) {
        const mask = 1 << tc.hil;
        const route = tc.timer | (tc.ch << 4) | (tc.comp << 8) | (tc.remap << 12);
        const moe = tc.timer === 1 ? 1 : 0;
        const dt = tc.comp ? 2 : 0;
        /* Wire-captured 50% PWM (250us period: PSC=7 -> 1MHz, ARR=249, CCR=125) */
        cases.push(makeCase({
            id: `tim${tc.timer}-ch${tc.ch}${tc.comp ? "n" : ""}-pwm50`,
            routeId: tc.routeId, suite: "timers-af", phase: "unlocked-capture", boundary: true,
            op: GAF_OP.TIM_OC, route,
            p0: (7 << 16) | 249, p1: (125 << 16) | (6 << 8) | moe | dt, p2: 4000,
            expectMask: mask, seed,
            probeCapture: { hz: 200000, count: 2048, mask },
            meta: { timer: tc.timer, ch: tc.ch, comp: tc.comp, periodUs: 250, highUs: 125, ocm: 6 }
        }));
        if (!smoke) {
            /* Boundary cases: CCR=0 (0% duty), CCR=ARR+1 (100% duty), Toggle (OCM=3), Force Active (5), Force Inactive (4) */
            for (const [bName, arr, ccr, ocm] of [
                ["ccr0", 199, 0, 6], ["ccr-top", 199, 200, 6], ["toggle", 99, 50, 3],
                ["force-hi", 199, 0, 5], ["force-lo", 199, 0, 4]
            ]) {
                cases.push(makeCase({
                    id: `tim${tc.timer}-ch${tc.ch}${tc.comp ? "n" : ""}-${bName}`,
                    routeId: tc.routeId, suite: "timers-af", phase: "unlocked-fast", boundary: true,
                    op: GAF_OP.TIM_OC, route,
                    p0: (7 << 16) | arr, p1: (ccr << 16) | (ocm << 8) | moe | dt, p2: 300,
                    expectMask: mask, seed, meta: { timer: tc.timer, ch: tc.ch, comp: tc.comp, bName, arr, ccr, ocm }
                }));
            }
        }
    }
    /* Seeded timer PWM parameter pairs */
    const seededTimCount = smoke ? 4 : 16;
    for (let i = 0; i < seededTimCount; ++i) {
        const s = rand();
        const tc = timerChannels[s % timerChannels.length];
        const arr = 99 + (s % 400);
        const ccr = 10 + ((s >>> 8) % (arr - 20));
        const ocm = (s & 1) ? 6 : 7;
        const route = tc.timer | (tc.ch << 4) | (tc.comp << 8) | (tc.remap << 12);
        cases.push(makeCase({
            id: `tim-seeded-${i}`, routeId: tc.routeId, suite: "timers-af", phase: "unlocked-fast",
            boundary: false, op: GAF_OP.TIM_OC, route,
            p0: (7 << 16) | arr, p1: (ccr << 16) | (ocm << 8) | (tc.timer === 1 ? 1 : 0) | (tc.comp ? 2 : 0), p2: 300,
            expectMask: 1 << tc.hil, seed: s, meta: { timer: tc.timer, ch: tc.ch, arr, ccr, ocm }
        }));
    }

    /* ── 4. USART TX & CK (USART1 default PA9/PA8, USART1 REMAP1 PB6, USART2 PA2/PA4) ── */
    const usartTxRoutes = [
        { id: "usart1-tx-default", routeId: "USART1.TX_RX.DEFAULT", usart: 1, remap: 0, clken: 0, mask: 1 << 9, txBit: 9 },
        { id: "usart1-tx-remap1-pb6", routeId: "USART1.TX_RX.REMAP1", usart: 1, remap: 1, clken: 0, mask: (1 << 11) | (1 << 9), txBit: 11, idleBit: 9 },
        { id: "usart1-ck-pa8", routeId: "USART1.CK.PA8", usart: 1, remap: 0, clken: 1, mask: (1 << 8) | (1 << 9), txBit: 9, ckBit: 8 },
        { id: "usart2-tx-default", routeId: "USART2.TX_RX.DEFAULT", usart: 2, remap: 0, clken: 0, mask: 1 << 2, txBit: 2 },
        { id: "usart2-ck-pa4", routeId: "USART2.CK.PA4", usart: 2, remap: 0, clken: 1, mask: (1 << 4) | (1 << 2), txBit: 2, ckBit: 4 }
    ];
    for (const ur of usartTxRoutes) {
        const s = rand();
        const word = 0x55; /* alternating bits guarantee rich TX + CK edges */
        const route = ur.usart | (ur.remap << 4) | (ur.clken << 8);
        cases.push(makeCase({
            id: ur.id, routeId: ur.routeId, suite: "usart-af", phase: "unlocked-capture", boundary: true,
            op: GAF_OP.USART_TX_CK, route, p0: 416, p1: 0, p2: word, p3: 5000,
            expectMask: ur.mask, seed: s,
            probeCapture: { hz: 200000, count: 4096, mask: ur.mask },
            meta: { ...ur, brr: 416, bitUs: 52, word }
        }));
    }

    /* ── 5. SPI1 Master TX (PA4=NSS, PA5=SCK, PA7=MOSI across modes 0-3, 8/16-bit, MSB/LSB) ── */
    const spiMasterCombos = smoke
        ? [[0, 0, 0, 0xa5], [3, 1, 1, 0x5a3c]]
        : [[0, 0, 0, 0xa5], [1, 0, 0, 0x3c], [2, 0, 1, 0xc3], [3, 1, 0, 0x965a], [0, 1, 1, 0x8001]];
    for (const [spimode, dff16, lsb, word] of spiMasterCombos) {
        const mask = (1 << 4) | (1 << 5) | (1 << 7);
        cases.push(makeCase({
            id: `spi1-master-m${spimode}-${dff16 ? 16 : 8}b-${lsb ? "lsb" : "msb"}`,
            routeId: "SPI1.MASTER_TX.DEFAULT", suite: "spi-af", phase: "unlocked-capture", boundary: true,
            op: GAF_OP.SPI1_XFER, route: (spimode << 4) | (dff16 << 8) | (lsb << 12),
            p0: 5, /* BR=/64 -> 125 kHz SCK */ p1: word, p2: 0, p3: 5000,
            expectMask: mask, seed,
            probeCapture: { hz: 1000000, count: 2048, mask, mode: (spimode & 2) ? 2 : 1, pin: 5 },
            meta: { spimode, dff16, lsb, word }
        }));
    }
    cases.push(makeCase({
        id: "spi1-miso-pa6-master-sample", routeId: "SPI1.MISO.PA6.DEFAULT", suite: "spi-af",
        phase: "unlocked-capture", boundary: true, op: GAF_OP.SPI1_XFER, route: 0,
        p0: 5, p1: 0xa5, p2: 0, p3: 5000, expectMask: (1 << 4) | (1 << 5) | (1 << 6) | (1 << 7), seed,
        probeCapture: { hz: 1000000, count: 2048, mask: (1 << 4) | (1 << 5) | (1 << 7), mode: 1, pin: 5 },
        meta: { spimode: 0, dff16: 0, lsb: 0, word: 0xa5 }
    }));

    /* ── 6. I2C1 Open-Drain Probe (default PB6/PB7 & remap1 PB8/PB9) ── */
    for (const [remap, routeId, mask] of [
        [0, "I2C1.DEFAULT.PB6_PB7", (1 << 11) | (1 << 12)],
        [1, "I2C1.REMAP1.PB8_PB9", (1 << 13) | (1 << 14)]
    ]) {
        cases.push(makeCase({
            id: `i2c1-probe-remap${remap}`, routeId, suite: "i2c-af", phase: "unlocked-capture", boundary: true,
            op: GAF_OP.I2C1_PROBE, route: remap, p0: 40, p1: 0x42 << 1, p2: 2000,
            expectMask: mask, seed,
            probeCapture: { hz: 500000, count: 2048, mask },
            meta: { remap }
        }));
    }

    /* ── 7. RCC MCO on PA8 (8 MHz HSI captured at 20 MHz by RP2350 PIO!) ── */
    cases.push(makeCase({
        id: "rcc-mco-hsi-pa8", routeId: "RCC.MCO.PA8", suite: "mco-af", phase: "unlocked-capture", boundary: true,
        op: GAF_OP.RCC_MCO, route: 5, p0: 2000, expectMask: 1 << 8, seed,
        probeCapture: { hz: 20000000, count: 2048, mask: 1 << 8, mode: 1, pin: 8 },
        meta: { mco: "HSI-8MHz" }
    }));

    /* ── 8. Phase B: Locked Digital Inputs (probe drives via PIO/DMA!) ── */
    /* 8a. Lock check + rejected output attempt + locked floating input probe-drive */
    cases.push(makeCase({
        id: "gpio-lock-digital-enforced", routeId: "GPIO.LOCK.ALL16", suite: "gpio-modes",
        phase: "locked-digital", boundary: true, op: GAF_OP.GPIO_LOCK, route: 0xffff,
        p0: 0, expectMask: 0xffff, seed, meta: { expectLocked: true }
    }));
    cases.push(makeCase({
        id: "gpio-locked-output-refused", routeId: "GPIO.OUTPUT_PP.ALL16", suite: "gpio-modes",
        phase: "locked-digital", boundary: true, op: GAF_OP.GPIO_MODE, route: 1,
        p0: 0x2, p1: 1, p2: 0, p3: 0, expectMask: 1, seed, meta: { expectStatus: 3 }
    }));
    cases.push(makeCase({
        id: "gpio-float-driven-all16", routeId: "GPIO.INPUT_FLOAT.ALL16", suite: "gpio-modes",
        phase: "locked-digital", boundary: true, op: GAF_OP.GPIO_MODE, route: 0xffff,
        p0: 0x4, p1: 0, p2: 4, p3: 16000, expectMask: 0xffff, seed,
        probeDrive: { mask: 0xffff, dwellUs: 2000, values: [0xa55a, 0xa55a, 0xa55a, 0xa55a] },
        meta: { expectPattern: 0xa55a }
    }));

    /* 8b. EXTI shared port-mux (PA0 vs PB0 on EXTI0; PA6..PA9 vs PB6..PB9 on EXTI6..9) */
    const extiMuxPairs = smoke
        ? [[0, 0, 15], [6, 6, 11]]
        : [[0, 0, 15], [6, 6, 11], [7, 7, 12], [8, 8, 13], [9, 9, 14]];
    for (const [line, paCh, pbCh] of extiMuxPairs) {
        const paMask = 1 << paCh, pbMask = 1 << pbCh;
        /* Route line to PA, toggle PB (expect 0 edges!), then toggle PA (expect edges!) */
        cases.push(makeCase({
            id: `exti-mux-L${line}-pa-rejects-pb`, routeId: "EXTI.PORT_MUX.SHARED", suite: "exti-routing",
            phase: "locked-digital", boundary: true, op: GAF_OP.EXTI_ROUTE, route: line,
            p0: 0, p1: 1, p2: 1, p3: 15000, expectMask: pbMask, seed,
            probeDrive: { mask: pbMask, dwellUs: 300, values: [0, 0, pbMask, 0, pbMask, 0, pbMask, 0] },
            meta: { line, mappedPort: "PA", drivenPort: "PB", expectEdges: 0 }
        }));
        cases.push(makeCase({
            id: `exti-mux-L${line}-pb-accepts-pb`, routeId: "EXTI.PORT_MUX.SHARED", suite: "exti-routing",
            phase: "locked-digital", boundary: true, op: GAF_OP.EXTI_ROUTE, route: line,
            p0: 1, p1: 1, p2: 1, p3: 15000, expectMask: pbMask, seed,
            probeDrive: { mask: pbMask, dwellUs: 300, values: [0, 0, pbMask, 0, pbMask, 0, pbMask, 0] },
            meta: { line, mappedPort: "PB", drivenPort: "PB", expectEdges: 3 }
        }));
        cases.push(makeCase({
            id: `exti-mux-L${line}-pa-accepts-pa`, routeId: "EXTI.DEFAULT.ALL16", suite: "exti-routing",
            phase: "locked-digital", boundary: true, op: GAF_OP.EXTI_ROUTE, route: line,
            p0: 0, p1: 3, p2: 1, p3: 15000, expectMask: paMask, seed,
            probeDrive: { mask: paMask, dwellUs: 300, values: [0, 0, paMask, 0, paMask, 0] },
            meta: { line, mappedPort: "PA", drivenPort: "PA", expectEdges: 4 }
        }));
    }

    /* 8c. Timer Input Capture (all 14 wired non-complementary channels) + TIM2 ETR External Clock Mode 2 */
    const icChannels = timerChannels.filter(tc => !tc.comp);
    for (const tc of (smoke ? [icChannels[0], icChannels[3], icChannels[7], icChannels[10]] : icChannels)) {
        const mask = 1 << tc.hil;
        cases.push(makeCase({
            id: `tim${tc.timer}-ic${tc.ch}-D${tc.hil}`, routeId: tc.routeId, suite: "timers-af",
            phase: "locked-digital", boundary: true, op: GAF_OP.TIM_IC_ETR,
            route: tc.timer | (tc.ch << 4), p0: (7 << 16) | 0xffff, p1: 0, p2: 15000,
            expectMask: mask, seed,
            probeDrive: { mask, dwellUs: 400, values: [0, 0, mask, 0, mask, 0, mask, 0] },
            meta: { timer: tc.timer, ch: tc.ch, expectedPeriodUs: 800 }
        }));
    }
    /* TIM2 ETR external clock mode 2 on PA0 (D0) */
    cases.push(makeCase({
        id: "tim2-etr-extclk2-pa0", routeId: "TIM2.CH1_ETR.PA0", suite: "timers-af",
        phase: "locked-digital", boundary: true, op: GAF_OP.TIM_IC_ETR,
        route: 2 | (1 << 4) | (1 << 8), p0: 0xffff, p1: 0, p2: 15000,
        expectMask: 1, seed,
        probeDrive: { mask: 1, dwellUs: 250, values: [0, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0] },
        meta: { expectedPulses: 5 }
    }));

    /* 8d. TIM1 BKIN on PA6 (D6, partial remap TIM1_REMAP=01): probe asserts active-high break */
    cases.push(makeCase({
        id: "tim1-bkin-pa6-partial", routeId: "TIM1.BKIN.PA6.PARTIAL", suite: "timers-af",
        phase: "locked-digital", boundary: true, op: GAF_OP.TIM_OC,
        route: 1 | (1 << 4) | (1 << 12), p0: (7 << 16) | 249, p1: (125 << 16) | (6 << 8) | 1 | 4, p2: 15000,
        expectMask: 1 << 6, seed,
        probeDrive: { mask: 1 << 6, dwellUs: 600, values: [0, 0, 1 << 6, 1 << 6, 0] },
        meta: { expectMoeCleared: true, expectBif: true }
    }));

    /* 8e. USART1 Remapped RX (PB7, D12) + USART1 Default RX (PA10, D10) + USART2 RX (PA3, D3) */
    const makeUart8N1 = (mask, byte) => [
        1, 1, 1, 0, ...Array.from({ length: 8 }, (_, b) => (byte >>> b) & 1), 1, 1
    ].map(bit => bit ? mask : 0);
    for (const [id, routeId, usart, remap, ch, byte, rtse] of [
        ["usart1-rx-default-pa10", "USART1.TX_RX.DEFAULT", 1, 0, 10, 0x5a, 0],
        ["usart1-rx-remap1-pb7", "USART1.TX_RX.REMAP1", 1, 1, 12, 0xa5, 0],
        ["usart2-rx-default-pa3", "USART2.TX_RX.DEFAULT", 2, 0, 3, 0x3c, 0],
        ["usart2-rx-rts-pa1", "USART2.CTS_RTS.PA0_PA1", 2, 0, 3, 0xc3, 1]
    ]) {
        const mask = 1 << ch;
        cases.push(makeCase({
            id, routeId, suite: "usart-af", phase: "locked-digital", boundary: true,
            op: GAF_OP.USART_RX_RTS, route: usart | (remap << 4) | (rtse << 8), p0: 416, p1: 0, p2: 1, p3: 15000,
            expectMask: mask, seed,
            probeDrive: { mask, dwellUs: 52, values: makeUart8N1(mask, byte) },
            meta: { usart, remap, byte, rtse }
        }));
    }

    /* 8f. SPI1 Slave RX on PA4/PA5/PA7 */
    {
        const nss = 1 << 4, sck = 1 << 5, mosi = 1 << 7, word = 0x6b;
        const values = [nss, nss];
        for (let b = 7; b >= 0; --b) {
            const m = ((word >>> b) & 1) ? mosi : 0;
            values.push(m, sck | m);
        }
        values.push(0, nss);
        cases.push(makeCase({
            id: "spi1-slave-rx-mode0", routeId: "SPI1.SLAVE_RX.DEFAULT", suite: "spi-af",
            phase: "locked-digital", boundary: true, op: GAF_OP.SPI1_XFER, route: 1,
            p0: 0, p1: 0, p2: 0, p3: 15000, expectMask: nss | sck | mosi, seed,
            probeDrive: { mask: nss | sck | mosi, dwellUs: 52, values },
            meta: { word }
        }));
    }

    /* ── 9. Phase C: Locked Analog Inputs (GPIO analog IDR=0 + ADC1 TIM3_TRGO scan + DMA1_CH1) ── */
    cases.push(makeCase({
        id: "gpio-analog-idr0-driven-high", routeId: "GPIO.ANALOG_INPUT.ALL16", suite: "gpio-modes",
        phase: "locked-analog", boundary: true, op: GAF_OP.GPIO_MODE, route: 0x80ff,
        p0: 0x0, p1: 0, p2: 4, p3: 16000, expectMask: 0x80ff, seed,
        probeDrive: { mask: 0x80ff, dwellUs: 2000, values: [0x80ff, 0x80ff, 0x80ff, 0] },
        meta: { expectIdrZero: true }
    }));
    /* ADC1 TIM3_TRGO scan + DMA1_CH1: 1-element boundary (IN0) and 4-channel scan (IN0, IN1, IN2, IN8) */
    cases.push(makeCase({
        id: "adc1-scan-1ch-in0-high", routeId: "ADC1.SCAN_TRIG_DMA", suite: "adc-af",
        phase: "locked-analog", boundary: true, op: GAF_OP.ADC_SCAN_DMA, route: 1,
        p0: 0, p1: (5 << 16), p2: (7 << 16) | 199, p3: (9500 << 16) | 10000, expectMask: 1, seed,
        probeDrive: { mask: 1, dwellUs: 2000, values: [1, 1, 1, 1] },
        meta: { channels: [0], drivenMask: 1 }
    }));
    cases.push(makeCase({
        id: "adc1-scan-4ch-pattern", routeId: "ADC1.SCAN_TRIG_DMA", suite: "adc-af",
        phase: "locked-analog", boundary: true, op: GAF_OP.ADC_SCAN_DMA, route: 4,
        p0: 0 | (1 << 5) | (2 << 10) | (8 << 15), p1: (5 << 16), p2: (7 << 16) | 199, p3: (9500 << 16) | 10000,
        expectMask: 0x8007, seed,
        probeDrive: { mask: 0x8007, dwellUs: 2000, values: [0x8005, 0x8005, 0x8005, 0x8005] },
        meta: { channels: [0, 1, 2, 8], drivenMask: 0x8005, expectHigh: [true, false, true, true] }
    }));

    if (caseId) {
        const found = cases.filter(c => c.id === caseId);
        assert.equal(found.length, 1, `Unknown case ID: ${caseId}`);
        return { generatorVersion: GENERATOR_VERSION, seed, mode, cases: found };
    }

    /* Group into phases; shuffle unlocked-fast batches and insert A-B-A control in full mode */
    if (!smoke) {
        const fast = cases.filter(c => c.phase === "unlocked-fast");
        const rest = cases.filter(c => c.phase !== "unlocked-fast");
        const control = fast.slice(0, 8).map(c => ({ ...c, id: `aba-repeat-${c.id}`, meta: { ...c.meta, abaOf: c.id } }));
        const shuffledFast = shuffle(fast, seed ^ 0x5a5a5a5a);
        return { generatorVersion: GENERATOR_VERSION, seed, mode, cases: [...shuffledFast, ...control, ...rest] };
    }
    return { generatorVersion: GENERATOR_VERSION, seed, mode, cases };
}

export function buildMinimizeCommand({ serial, mode, seed, caseId, output }) {
    return `node host/cli/gpio-af-campaign.js run --serial ${serial} --mode ${mode} --seed ${seed} --case-id ${caseId} --output ${output}`;
}
