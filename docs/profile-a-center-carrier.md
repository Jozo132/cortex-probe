# Profile A center-aligned carrier fixture

This is a fixture and reference milestone, not a silicon qualification. The checked-in Profile A wiring was compared with the TIM1 partial-remap routes; physical continuity and the live timer mapping have not been measured for this fixture. Keep all power stages disconnected.

| Signal | TIM1 partial remap | STM32F103C8T6 LQFP48 | Existing Profile A |
| --- | --- | --- | --- |
| U_H | CH1 | PA8, pin 29 | D8 / GP8 |
| U_L | CH1N | PA7, pin 17 | D7 / GP7 |
| V_H | CH2 | PA9, pin 30 | D9 / GP9 |
| V_L | CH2N | PB0, pin 18 | D15 / GP15 |
| W_H | CH3 | PA10, pin 31 | D10 / GP10 |
| W_L | CH3N | PB1, pin 19 | Not wired |

For the sixth capture line, disconnect D11/GP11 from PB6, then connect D11/GP11 to PB1 (package pin 19), retaining the common ground. Do not tee PB1 into the existing PB6 connection. Verify continuity and isolation before enabling TIM1 CH3N. The supplied agent does not enable PB1. Before using D11 as an RP2350 output on the altered harness, the Profile A receiver admission must also be changed to check PB1 rather than PB6; do not drive it with the current policy.

## Offline fixture and reference

Build the SRAM agent and run the vector checks from the repository root:

```sh
make -f targets/stm32f103c8/sram-agent/Makefile OUT_DIR="$PWD/build/carrier-fixture" carrier
node --test host/tests/carrier-reference.test.js
PICO_SDK_PATH="$PICO_SDK_PATH" node scripts/ci.cjs native host firmware
```

The fixture uses a nominal 8 MHz TIM1 clock with PSC=0 and CKD=0, and encodes the exact interval for each DTG register value. Center mode uses PWM mode 2 and one compare preload per phase; the intended epoch is up-counting from zero, with all three compares latching at the full-period underflow boundary. The fixture checks the observed counter direction and records DWT timestamps for these updates. These timestamps are not pad measurements. The reference vectors use a common carrier, unequal initial duties and a swap, then 24 reference positions plus the closing point of one electrical cycle. Only the modulation references are separated by 120 electrical degrees. Fixed and held-out seeds are 42 and 2917185653.

| Requested | Programmed center ARR | Nominal carrier | STM32 → RP2350 | RP2350 → STM32 | Resolution evidence |
| --- | ---: | ---: | --- | --- | --- |
| 1 kHz | 4000 | 1000 Hz | Not run | Not run | Unmeasured |
| 5 kHz | 800 | 5000 Hz | Not run | Not run | Unmeasured |
| 10 kHz | 400 | 10000 Hz | Not run | Not run | Unmeasured |
| 15 kHz | 267 | 14981.273 Hz | Not run | Not run | Unmeasured |
| 20 kHz | 200 | 20000 Hz | Not run | Backend not implemented | Unmeasured |

The existing finite PIO/DMA capture can sample the five wired pins together. Its window is bounded by the sample rate and buffer capacity; a slower window may help observe modulation but cannot replace a high-resolution dead-time window. No carrier capture runner or probe generation backend is supplied by this milestone. The previous 32 us logic-preset tick and the existing 40 us minimum stimulus dwell do not support this generation requirement. Do not infer alignment from a fixed-duty trace without a carrier reference. Do not infer lack of overlap below resolution or six-line skew from separate per-channel timebases.

With an already authorized cooperative connection, the existing SDK can arm a passive five-line capture. Start the separately controlled target waveform only after `start()` resolves. This snippet does not drive any pins or run the SRAM agent:

```js
const mask = 0x8780; // D7, D8, D9, D10, D15
await probe.gpio.receive(mask);
try {
	const { capacityWords } = await probe.capture.limits();
	if (capacityWords * 2 < 1202) throw new Error("Insufficient capture buffer");
	await probe.capture.start({ hz: 4000000, count: 1202, mask, width: 16, mode: 1, pin: 8 });
	// Start the separately controlled waveform here.
	let status;
	do {
		status = await probe.capture.status();
		if (status.state === "running") await new Promise(resolve => setTimeout(resolve, 5));
	} while (status.state === "running");
	if (status.state !== "done") throw new Error(`Capture ${status.state}`);
	const runs = [];
	for (let offset = 0; offset < status.count;) {
		const chunk = await probe.capture.readRle(offset);
		runs.push(...chunk.runs);
		offset = chunk.nextOffset;
	}
	console.log({ nominalSampleNs: 1e9 / status.sampleHz, runs });
} finally {
	try { await probe.capture.cancel(); }
	finally { await probe.gpio.release(); }
}
```

The SRAM agent SHA-256 is `843252bd9fdf3ef63d4f1afd2195ebcbed4c8540289ae96518f3ae60ad63d747`. No new probe UF2 is proposed, no firmware was installed, and no bench run was performed. Continue with the five-line fixture before adding W_L. Any physical runner must retain the pinned observer, receiver checks, leases, and postflight verification. The previous watchdog-reset experiments observed PA10 driven low; reset-to-output-disable timing remains unmeasured. Do not treat the watchdog as an electrical interlock.