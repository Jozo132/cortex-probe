import { setTimeout as sleep } from "node:timers/promises";

export const FLASH_BASE = 0x08000000;
export const FLASH_PAGE = 1024;
const KEY = 0x40022004;
const STATUS = 0x4002200c;
const CONTROL = 0x40022010;
const ADDRESS = 0x40022014;
const ERRORS = 0x14;
const LOCK = 0x80;

export function inRange(address, length, base, size) {
    return Number.isSafeInteger(address) && Number.isSafeInteger(length) &&
        length >= 0 && address >= base && address + length <= base + size;
}

export async function waitFor(read, accept, label, timeout = 1000) {
    const deadline = performance.now() + timeout;
    do {
        const value = await read();
        if (accept(value)) return value;
        await sleep(1);
    } while (performance.now() < deadline);
    throw new Error(`${label} timed out`);
}

// CH32V003 and STM32F103 share these standard main-flash operations.
export async function programFlash(memory, pages, { flashSize, checkPower, signal }) {
    if (!pages.size) throw new RangeError("No flash pages to program");
    for (const [address, data] of pages) {
        if (address % FLASH_PAGE || !inRange(address, FLASH_PAGE, FLASH_BASE, flashSize) ||
            !Buffer.isBuffer(data) || data.length !== FLASH_PAGE) throw new RangeError("Invalid flash page");
    }
    signal?.throwIfAborted();
    await checkPower();
    const ready = () => waitFor(() => memory.read32(STATUS), status => !(status & 1), "Flash controller");
    const complete = async () => {
        const status = await ready();
        if ((status & ERRORS) || !(status & 0x20)) throw new Error(`Flash operation failed (STATR=0x${status.toString(16)})`);
        await memory.write32(STATUS, 0x20);
    };
    await ready();
    try {
        if ((await memory.read32(CONTROL)) & LOCK) {
            await memory.write32(KEY, 0x45670123);
            await memory.write32(KEY, 0xcdef89ab);
            if ((await memory.read32(CONTROL)) & LOCK) throw new Error("Flash controller stayed locked");
        }
        await memory.write32(STATUS, ERRORS | 0x20);
        for (const [address, data] of pages) {
            signal?.throwIfAborted();
            if ((await memory.readMemory(address, FLASH_PAGE)).equals(data)) continue;
            await memory.write32(CONTROL, 2);
            await memory.write32(ADDRESS, address);
            await memory.write32(CONTROL, 0x42);
            await complete();
            await memory.write32(CONTROL, 1);
            for (let offset = 0; offset < data.length; offset += 2) {
                signal?.throwIfAborted();
                const value = data.readUInt16LE(offset);
                if (value === 0xffff) continue;
                await memory.write16(address + offset, value);
                await complete();
            }
            await memory.write32(CONTROL, 0);
            if (!(await memory.readMemory(address, FLASH_PAGE)).equals(data)) {
                throw new Error(`Flash verification failed at 0x${address.toString(16)}`);
            }
        }
    } finally {
        await memory.write32(CONTROL, LOCK);
        if (!((await memory.read32(CONTROL)) & LOCK)) throw new Error("Flash controller failed to relock");
    }
}

export function imagePages(image, { start, length, blockSize }) {
    if (!Buffer.isBuffer(image) || !image.length || image.length > length) {
        throw new RangeError(`Expected a raw image of 1–${length} bytes`);
    }
    const pages = new Map();
    for (let offset = 0; offset < image.length; offset += blockSize) {
        const page = Buffer.alloc(blockSize, 0xff);
        image.copy(page, 0, offset, offset + blockSize);
        pages.set(start + offset, page);
    }
    return pages;
}
