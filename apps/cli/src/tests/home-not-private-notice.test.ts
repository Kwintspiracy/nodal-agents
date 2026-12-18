// home-not-private-notice.test.ts — what `up` says when the Nodal folder could
// not be made private when it was opened.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openNodalHome } from '@nodal-agents/shared/nodal-instances';
import {
  _forgetPrivateFoldersForTests,
  _setSystemToolTimeoutForTests,
} from '@nodal-agents/shared/private-folder';
import { homeNotPrivateNotice } from '../lib/config.ts';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'nodal-notice-'));
  _forgetPrivateFoldersForTests();
});
afterEach(() => {
  _setSystemToolTimeoutForTests(null);
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('up says when the Nodal folder is not private @cap:installer-et-demarrer/moteur', () => {
  it('a folder made private: nothing to say', () => {
    const home = join(root, 'home');
    openNodalHome({ NODALAI_HOME: home }, root);
    expect(homeNotPrivateNotice(home)).toBeNull();
  });

  it.skipIf(process.platform !== 'win32')(
    'a folder that could not be made private: the code, the folder, what still works and the way out',
    () => {
      const home = join(root, 'home');
      _setSystemToolTimeoutForTests(1);
      openNodalHome({ NODALAI_HOME: home }, root);
      const said = homeNotPrivateNotice(home);
      expect(said).toContain('PRIVATE_FOLDER_TOOL_TIMEOUT');
      expect(said).toContain(home);
      expect(said).toContain('Nodal runs from it, but refuses to write a secret there');
      expect(said).toContain('NODALAI_HOME');
    },
  );
});
