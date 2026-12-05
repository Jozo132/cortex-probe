# RP2350 archive streaming diagnosis

The preserved Profile A image `128b8bd9ebc37234b083d41e` reproduces a firmware
reply-buffer overrun in virtual USB. This is separate from the emulator's DMA
destination-reporting defect. No physical MCU was flashed or used to establish
that the same defect caused the original physical lockup.

## First incorrect write

The Master SDK starts passive capture at 10 kHz, width 16, mask 1, then reads
command `0x0622` through CDC IN endpoint `0x82`. The archived ELF and linker map
place the two 512-byte DMA blocks at `0x20001800`; core 0's stack ends at the
exclusive SRAM limit, `0x20082000`.

At archived `master_service+0x168`, `SP=0x20081e28` and `R2=SP+36` gives
`probe_dispatch` the stack reply object at `0x20081e4c`. Its 16-byte packet header
is followed by a 258-byte data array (`2 + 16 * PROBE_TIMING_LIMIT`, with a limit
of 16), then the two flags at offsets 274 and 275 from the object base. The
serializer gets the correct data pointer, `0x20081e5c`, but the wrong capacity.

| Item | Archived behavior |
| --- | --- |
| Stream block | 128 words, two 16-bit samples per word |
| Reply layout | 4-byte sequence at offset 0; word `n` at `4 + 4*n` |
| Size | 516-byte payload; 532 decoded frame bytes, within the 1,024-byte payload limit |
| First object overrun | Word 63 starts at data offset 256 and crosses into the two flags |
| First write beyond SRAM | Word 104 at data offset 420, `R0=0x20082000`, `R1=0` |

The disassembly at `0x10004f18` reads one packed source word per iteration and
the call at `0x10004f24` passes the destination to `probe_put32`. The instruction
at `0x10001dac` is `str r1, [r0]`. Live source and destination registers advance
by four. The loop bound is compiled in, not derived from DMA. The pointer and
stack arithmetic match the disassembly up to the first software overwrite; the
overflow itself then scribbles on the stack. The strict SRAM stop prevents a
later write and does not create the earlier overwrite. The response never
reaches `probe_encode` in the archived run.

The corrected firmware gives dispatch a statically allocated reply with room
for the maximum payload. The separate corrected ELF returns ordered blocks
through the same SDK and emulator, including during paced IN and after an 80 ms
IN stall. It reports one overflow, cancels and restarts at sequence zero, and
still answers Master INFO. Launch and verify these checks without a board.

## Run The Comparison

Build WASM (`npm --prefix tools/cortex-emu run build`), the probe native tests,
and a separate corrected Profile A ELF that includes continuous capture. The
normal Master SDK must provide `captureStream`; use `STREAM_MASTER_SDK` to
override the default `host/src` directory when testing a separate checkout.
Use local, separately acquired inputs for the A2 ROM and its ELF symbol file:

```sh
cmake -DARCHIVE_DIR="$archive" -DEMU_TEST="$native_emu_test" \
  -DSTREAM_ROM_BIN="$a2_rom" -DSTREAM_ROM_ELF="$a2_symbols" \
  -DSTREAM_CORRECTED_ELF="$corrected_elf" -P tests/verify_stream_archive.cmake
```

The verifier checks archived hashes, requires the exact first-block SRAM stop,
and rejects an unsuccessful corrected-image stress run. Omit
`STREAM_CORRECTED_ELF` for the archive-only runtime regression. The ROMs and
firmware binaries remain local test inputs. See Cortex-emu's RP2350 readiness
notes for hardware references and trace configuration.