const seconds = ms => `${Math.max(0, Math.floor(ms / 1000))} s`;

export function createCampaignProgress({ now = () => performance.now(), write = line => process.stderr.write(line),
    intervalMs = 15000 } = {}) {
    const started = now();
    let phase = "starting", phaseStart = started, lastBeat = started, lastResponse, deadline;
    let completed = 0, total, active, lastCompleted, lastError;
    const print = message => {
        const elapsed = Math.max(0, Math.floor((now() - started) / 1000));
        const stamp = [Math.floor(elapsed / 60), elapsed % 60].map(value => String(value).padStart(2, "0")).join(":");
        write(`[${stamp}] ${message.replace(/[\r\n]+/g, " ")}\n`);
    };
    const prefix = () => active === undefined ? "" : `Trial ${completed + 1}/${total} ${active ? `${active} | ` : ""}`;
    const heartbeat = () => {
        const current = now();
        if (current - Math.max(phaseStart, lastBeat) < intervalMs) return;
        lastBeat = current;
        const response = lastResponse === undefined ? "no confirmed device response yet" :
            `last device response ${seconds(current - lastResponse)} ago`;
        const limit = deadline === undefined ? "no phase deadline" : `deadline in ${seconds(deadline - current)}`;
        print(`${prefix()}${phase} | ${response} | ${limit}`);
    };
    const timer = setInterval(heartbeat, Math.min(intervalMs, 1000));
    timer.unref();
    return {
        phase(message, until) {
            phase = message;
            deadline = until;
            phaseStart = now();
            print(`${prefix()}${message}`);
        },
        plan(count) {
            total = count;
            print(`Trials ${completed}/${total} | ${phase} | ${completed ? "plan updated" : "planned"}`);
        },
        begin(details = "") { active = details; },
        end() { active = undefined; },
        complete(details) {
            ++completed;
            lastCompleted = active || undefined;
            active = undefined;
            print(`Trial ${completed}/${total} complete | ${details}`);
        },
        failure(error) {
            if (error === lastError) return;
            lastError = error;
            const message = error instanceof Error ? error.message : String(error);
            const last = lastCompleted ? ` (${lastCompleted})` : "";
            print(`${prefix()}${phase} failed: ${message}${total === undefined ? "" : ` | last completed trial ${completed}/${total}${last}`}`);
        },
        response() { lastResponse = now(); },
        heartbeat,
        close() { clearInterval(timer); }
    };
}

/** @template Result @param {(progress: ReturnType<typeof createCampaignProgress>) => Promise<Result>} run */
export async function withCampaignProgress(run) {
    const progress = createCampaignProgress();
    try { return await run(progress); }
    catch (error) { progress.failure(error); throw error; }
    finally { progress.close(); }
}