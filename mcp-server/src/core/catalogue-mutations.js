import { id as chainId } from "ethers";
import { ConflictError, ValidationError } from "./errors.js";

// Single-backend write-through journal, like the policy/overlay stores. Seed
// definitions are reproducible; ingested search results are not. Persist their
// exact listed terms alongside operator definitions and lifecycle overrides.
// No hydration call touches funding rails.
export class CatalogueMutations {
  constructor(catalogue, stateStore) {
    this.catalogue = catalogue;
    this.stateStore = stateStore;
    this.records = new Map();
    this.queue = Promise.resolve();
  }

  async hydrate() {
    const records = await this.stateStore.listCatalogueMutations();
    for (const record of records) {
      if (record.schemaVersion !== 1 || record.jobId !== this.catalogue.normalizeId(record.jobId)) {
        throw new Error("invalid_catalogue_mutation");
      }
      this.records.set(record.jobId, record);
      if (record.definition) {
        if (!["operator", "ingest"].includes(record.origin) || record.definition.id !== record.jobId) {
          throw new Error("invalid_operator_catalogue_definition");
        }
        // Already-normalized definitions must not be normalized a second time:
        // doing so can restamp lifecycle dates or change committed terms.
        this.catalogue.restoreJob(record.definition);
      }
    }
    // Apply chain-id retirements after all definitions, independent of storage order.
    for (const job of this.catalogue.jobs) {
      const chain = this.records.get(chainId(job.id));
      const record = isRetired(chain) ? chain : this.records.get(job.id);
      if (record?.lifecycle) job.lifecycle = structuredClone(record.lifecycle);
    }
    return { operatorDefinitions: records.filter(({ definition, origin }) => definition && origin === "operator").length,
      ingestedDefinitions: records.filter(({ definition, origin }) => definition && origin === "ingest").length,
      lifecycleOverrides: records.filter(({ lifecycle }) => lifecycle).length,
      tombstones: records.filter(isRetired).length };
  }

  assertCanIngest(input) {
    const id = this.catalogue.normalizeId(input.id);
    const sourceKey = upstreamKey(input);
    const hash = chainId(id);
    const retired = [...this.records.values()].find((record) => isRetired(record)
      && (record.jobId === id || record.jobId === hash || (sourceKey && record.sourceKey === sourceKey)));
    if (retired) throw new ConflictError("Catalogue retirement requires an explicit operator reopen.",
      "catalogue_job_retired", { jobId: id, retiredJobId: retired.jobId });
  }

  serialize(action) {
    const pending = this.queue.then(action);
    this.queue = pending.catch(() => {});
    return pending;
  }

  persistOperator(job) {
    return this.serialize(() => {
      this.assertCanIngest(job);
      return this.write(this.operatorRecord(job));
    });
  }

  operatorRecord(job) {
    return { schemaVersion: 1, jobId: job.id, origin: "operator", definition: structuredClone(job),
      lifecycle: structuredClone(job.lifecycle), sourceKey: upstreamKey(job) };
  }

  commitIngest(definition) {
    return this.serialize(async () => {
      this.assertCanIngest(definition);
      const before = this.catalogue.jobs.find(({ id }) => id === definition.id);
      const job = this.catalogue.upsertJob(definition);
      try {
        await this.write({ ...this.operatorRecord(job), origin: this.records.get(job.id)?.origin ?? "ingest" });
        return job;
      } catch (error) {
        if (before) this.catalogue.restoreJob(before);
        else this.catalogue.removeJob(job.id);
        throw error;
      }
    });
  }

  persistIngestedState(job) {
    return this.serialize(async () => {
      // Do not overwrite a newer definition or a concurrent lifecycle override.
      if (this.catalogue.jobs.find(({ id }) => id === job.id) !== job) return;
      const previous = this.records.get(job.id);
      await this.write({ ...this.operatorRecord(job), origin: previous?.origin ?? "ingest",
        ...(previous?.lifecycle ? { lifecycle: structuredClone(previous.lifecycle) } : {}) });
    });
  }

  updateLifecycle(jobId, patch, audit) {
    return this.serialize(async () => {
      const id = this.catalogue.normalizeId(jobId);
      const previous = this.records.get(id);
      const job = this.catalogue.jobs.find((entry) => entry.id === id);
      // A hash-only retirement must never certify a known listing for cleanup.
      if (patch?.tombstone === true && /^0x[0-9a-f]{64}$/.test(id)) {
        const catalogueId = this.catalogue.jobs.find(entry => chainId(entry.id) === id)?.id
          ?? [...this.records.values()].find(record => record.definition && chainId(record.jobId) === id)?.jobId;
        if (catalogueId) {
          throw new ConflictError(`Archive catalogue job ${catalogueId} by its catalogue id.`,
            "catalogue_job_known", { jobId: catalogueId });
        }
      }
      if (!job && patch?.tombstone === true && !previous?.definition) {
        if (patch.action !== "archive" || (patch.status !== undefined && patch.status !== "archived")) {
          this.catalogue.requireJob(id);
        }
        const reason = typeof patch.reason === "string" ? patch.reason.trim() : "";
        if (!reason || reason.length > 500) throw new ValidationError("A retirement reason of 1–500 characters is required.");
        if (!id || (/^0x/i.test(id) && !/^0x[0-9a-f]{64}$/i.test(jobId.trim()))) {
          throw new ValidationError("Expected a catalogue id or a 32-byte chain id.");
        }
        if (previous?.lifecycle?.status === "archived") return structuredClone(previous);
        const lifecycle = { status: "archived", archivedAt: new Date().toISOString(), reason };
        const record = await this.write({ ...previous, schemaVersion: 1, jobId: id, lifecycle });
        audit?.({ jobId: id, reason });
        return record;
      }
      // Tombstones for reproducible rows have no definition after restart.
      // Reopening such a row changes only its override; ingest supplies terms.
      const scratch = job ?? (previous && { id, lifecycle: previous.lifecycle });
      if (!job && scratch) this.catalogue.jobs.push(scratch);
      const before = scratch && structuredClone(scratch.lifecycle);
      try {
        const updated = this.catalogue.updateJobLifecycle(id, patch);
        const lifecycle = structuredClone(updated.lifecycle);
        if (!job && scratch) this.catalogue.removeJob(id);
        await this.write({ schemaVersion: 1, jobId: id, ...previous, lifecycle,
          ...(previous?.definition ? { definition: { ...previous.definition, lifecycle } } : {}),
          sourceKey: previous?.sourceKey ?? upstreamKey(job) });
        return updated;
      } catch (error) {
        if (scratch) scratch.lifecycle = before;
        throw error;
      } finally {
        if (!job && scratch) this.catalogue.removeJob(id);
      }
    });
  }

  async write(record) {
    await this.stateStore.putCatalogueMutation(record);
    this.records.set(record.jobId, structuredClone(record));
    return record;
  }
}

function isRetired(record) {
  return ["archived", "paused"].includes(record?.lifecycle?.status);
}

function upstreamKey(job) {
  const source = job?.source;
  return source?.type === "github_issue" && source.repo && source.issueNumber
    ? `github:${String(source.repo).toLowerCase()}#${Number(source.issueNumber)}` : undefined;
}
