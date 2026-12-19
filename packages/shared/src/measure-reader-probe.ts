// THROWAWAY (measure/1217-std-token, never merged): the current permission
// reader, run on each path given, by whoever runs this file. Prints, never fails.
import { assertPrivateFolder } from './private-folder';

for (const path of process.argv.slice(2)) {
  const started = Date.now();
  try {
    assertPrivateFolder(path);
    console.log(`  ${path}: private (${Date.now() - started} ms)`);
  } catch (err) {
    const e = err as { code?: string; message?: string };
    console.log(
      `  ${path}: ${e.code ?? 'no code'}: ${e.message ?? String(err)} (${Date.now() - started} ms)`,
    );
  }
}
