// @ts-check
"use strict";

/** @typedef {{id: string, value: unknown, uncertainty?: number, unit?: string}} Observation */
/** @typedef {{schemaVersion: 1, source: 'physical' | 'synthetic', target: {id: string, revision?: string},
 * firmwareSha256?: string, scenarioId: string, stimulus: unknown, environment?: Record<string, unknown>,
 * observations: Observation[]}} Fixture */

export class ReplayBackend {
    #fixture;

    /** @param {Fixture} fixture */
    constructor(fixture) {
        if (fixture?.schemaVersion !== 1 || !["physical", "synthetic"].includes(fixture.source) ||
            !fixture.target?.id || !fixture.scenarioId || fixture.stimulus === undefined || !Array.isArray(fixture.observations)) {
            throw new Error("Invalid Cortex-probe replay fixture");
        }
        if (fixture.source === "physical" && (!fixture.target.revision ||
            !/^[0-9a-f]{64}$/i.test(fixture.firmwareSha256 ?? ""))) {
            throw new Error("Physical fixtures require a silicon revision and firmware SHA-256");
        }
        const ids = new Set();
        for (const observation of fixture.observations) {
            if (!observation?.id || observation.value === undefined || ids.has(observation.id) ||
                (observation.uncertainty !== undefined && (!Number.isFinite(observation.uncertainty) || observation.uncertainty < 0)) ||
                (fixture.source === "physical" && typeof observation.value === "number" && observation.uncertainty === undefined)) {
                throw new Error("Invalid, duplicate, or unqualified observation");
            }
            ids.add(observation.id);
        }
        this.#fixture = structuredClone(fixture);
    }

    /** @param {{id: string}} scenario */
    async run(scenario) {
        if (scenario?.id !== this.#fixture.scenarioId) throw new Error("Replay has no matching scenario");
        return structuredClone(this.#fixture);
    }
}