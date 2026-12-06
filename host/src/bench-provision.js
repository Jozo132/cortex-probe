import { createHash } from "node:crypto";
import { validateUf2 } from "./install.js";

const digest = data => createHash("sha256").update(data).digest("hex");

/** @param {any} report @param {Buffer} backup @param {Buffer} recovery @param {string} recoverySha256
 * @param {string} serial @param {number} now */
export function validateBenchProvision(report, backup, recovery, recoverySha256, serial, now = Date.now()) {
    if (!/^[0-9a-f]{16}$/i.test(serial) || !report || report.status !== "passed" ||
        String(report.serial).toLowerCase() !== serial.toLowerCase() ||
        !report.verification?.flashReadback || !report.verification?.internalDiagnostics ||
        report.preflash?.scope !== "full-flash" || !report.preflash?.verifiedReadback ||
        report.preflash.startAddress !== 0x10000000 || report.preflash.bytes !== backup.length ||
        report.flashSize?.bytes !== backup.length || backup.length !== 4 * 1024 * 1024 ||
        !/^[0-9a-f]{64}$/i.test(report.preflash.sha256 ?? "") || digest(backup) !== report.preflash.sha256.toLowerCase())
        throw new Error("A verified full-device installer backup for the selected serial is required");
    const finished = Date.parse(report.finishedAt);
    if (!Number.isFinite(finished) || finished > now || now - finished > 2 * 60 * 60 * 1000)
        throw new Error("The verified installer backup must be less than two hours old");
    if (!report.expectedBuildId || !report.profile) throw new Error("Installer identity is missing");
    if (!/^[0-9a-f]{64}$/i.test(recoverySha256) || digest(recovery) !== recoverySha256.toLowerCase())
        throw new Error("Original recovery image checksum mismatch");
    validateUf2(recovery, backup.length);
    for (let offset = 0x0db000; offset < 0x1fc000; ++offset)
        if (backup[offset] !== 0xff) throw new Error("Candidate bench region contains unexplained data");
    return Buffer.from(report.preflash.sha256, "hex");
}