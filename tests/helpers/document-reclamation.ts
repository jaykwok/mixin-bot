import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { join } from "node:path";

/** Verify completed jobs delete `.work` scratch immediately on all platforms and leave no leaked intermediates. */
export async function checkDocumentReclamation(job: string, _succeeded?: boolean, _isolated = false) {
  const files = await readdir(job);
  assert.ok(!files.includes(".work"), "completed job retained its scratch");
  assert.ok(!files.includes(".reclamation.json"), "completed job wrote an obsolete reclamation receipt");
  assert.ok(files.every(file => !file.endsWith(".request.json") && !file.startsWith("office-")), "intermediates escaped scratch");
}

/** Completed and cancelled Office profiles are immediately removed on all platforms; no receipts remain. */
export async function retainedOfficeProfiles(tempDirs: string[], _systemTemp: string): Promise<string[]> {
  for (const tempDir of tempDirs) {
    const root = join(tempDir, ".office-jobs");
    const files = await readdir(root).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [] as string[];
      throw error;
    });
    assert.deepEqual(files, [], "completed/cancelled Office job left receipts in .office-jobs");
  }
  return [];
}
