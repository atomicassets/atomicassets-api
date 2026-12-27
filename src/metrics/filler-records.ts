import * as os from 'os';
import { Counter, register } from 'prom-client';

// Registered on the default registry for the reason given in filler-publish.ts:
// the reader runs in a forked worker, and only that registry reaches a scrape.

export type SkippedRecordReason = 'unlisted_action' | 'unlisted_action_current_abi' | 'unauthorized_log' | 'undecodable_row';

export const recordsSkipped = new Counter({
    name: 'eos_contract_api_filler_records_skipped_total',
    help: 'Action traces and table rows the filler did not process, by contract and reason',
    labelNames: ['process', 'hostname', 'filler_name', 'contract', 'reason'],
    registers: [register]
});

export function countSkippedRecord(fillerName: string, contract: string, reason: SkippedRecordReason): void {
    recordsSkipped.inc({ process: 'filler', hostname: os.hostname(), filler_name: fillerName, contract, reason });
}

export function resetFillerRecordMetrics(): void {
    recordsSkipped.reset();
}
