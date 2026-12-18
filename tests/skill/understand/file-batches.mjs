import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fileDigest, readFullManifest } from '../../../understand-anything-plugin/skills/understand/full-analysis-contract.mjs';

const completeBatch = fileURLToPath(new URL('../../../understand-anything-plugin/skills/understand/complete-batch.mjs', import.meta.url));

export function fileNode({ path }) {
  return { id: `file:${path}`, type: 'file', name: basename(path), filePath: path, summary: path, tags: [], complexity: 'simple' };
}

// Use fixed assignments when the test needs particular endpoints in separate batches.
export function writeBatchManifest(intermediate, groups) {
  const batches = groups.map((files, index) => ({ batchIndex: index + 1, files }));
  const path = join(intermediate, 'batches.json');
  writeFileSync(path, JSON.stringify({ totalBatches: batches.length, batches }));
  writeFileSync(join(intermediate, 'analysis-run.json'), JSON.stringify({
    runId: randomUUID(), manifestDigest: fileDigest(path),
  }));
}

// Emit file nodes only so that any recovered symbols and edges come from the merger.
export function completeFileBatches(root, failures = []) {
  const { intermediate, manifest } = readFullManifest(root);
  const failed = new Set(failures.map(failure => failure.filePath));
  for (const { batchIndex, files } of manifest.batches) {
    const nodes = files.filter(file => !failed.has(file.path)).map(fileNode);
    const assigned = failures.filter(failure => files.some(file => file.path === failure.filePath));
    const args = [completeBatch, root, String(batchIndex), '1'];
    writeFileSync(join(intermediate, `batch-${batchIndex}.json`), JSON.stringify({ nodes, edges: [] }));
    if (assigned.length) {
      const path = join(intermediate, `failures-${batchIndex}.json`);
      writeFileSync(path, JSON.stringify(assigned));
      args.push(path);
    }
    execFileSync(process.execPath, args, { stdio: 'pipe' });
  }
}
