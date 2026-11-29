// After a run, the main window checks the pack (docs/RUNNER.md §4). Rust then
// decides by the report: ready, another repair run, or it needs a look.

import { autoExport } from '@/lib/export/export';
import { failCheck, finishCheck, readPackOutputs, type CheckReport } from '@/lib/app/native';
import { checkPack, type RawPack } from '@/lib/pack/validate';
import { asApiError } from '@/lib/store/errors';
import { runsToCheck } from '@/lib/store/runs';

import { repairTexts } from './prompts';

export function reportOn(raw: RawPack): CheckReport {
  const { errors, warnings, request } = checkPack(raw);
  return { errors, warnings, repair: errors.length > 0 && request ? repairTexts(request, errors) : null };
}

let checking = false;
let again = false;

/** Checks every finished run that still needs it. Asked while it does, it looks once more. */
export async function checkFinishedRuns(): Promise<void> {
  again = true;
  if (checking) return;
  checking = true;
  try {
    while (again) {
      again = false;
      for (const run of await runsToCheck()) {
        let report: CheckReport;
        try {
          report = reportOn(await readPackOutputs(run.packId));
        } catch (err) {
          // Or the run would hold up the queue for good. (Fails when it was
          // cancelled meanwhile, which is fine.)
          await failCheck(run.id, asApiError(err, 'The pack could not be checked.').message).catch(() => {});
          continue;
        }
        try {
          await finishCheck(run.id, report);
        } catch (err) {
          await failCheck(run.id, asApiError(err, 'The pack could not be checked.').message).catch(() => {});
          continue;
        }
        // Ready. Not waited for: other runs may need their check.
        if (report.errors.length === 0) {
          void autoExport(run.packId).catch((err) => console.error('Export when ready:', err));
        }
      }
    }
  } finally {
    checking = false;
  }
}
