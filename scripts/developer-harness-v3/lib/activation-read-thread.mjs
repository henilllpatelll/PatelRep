// Developer Harness V3 (Milestone 1 package 1, doc 94 D4) — the worker thread of lib/activation-store.mjs openServiceActivationStore: ONE read of ONE installed activation record, then it ends. It exists because the rights
// check of the record's folders is a blocking PowerShell call (about 1 s, at most 120 s): here it blocks this thread and not the account service. It is told a milestone, never a path, and it judges exactly what
// readRecordFile judges; the store decides about the age, the source (orchestrator/live/activation-record.mjs) about the content.
import { parentPort, workerData } from 'node:worker_threads'
import { activationRecordPath, readRecordFile } from './activation-store.mjs'

parentPort.postMessage(readRecordFile(activationRecordPath(workerData?.milestone)))
