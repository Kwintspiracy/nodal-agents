// private-folder-rights.test.ts — what one entry of a Windows access list
// lets its principal do, read from its SDDL fields (#1217). Pure: no tool runs.

import { describe, expect, it } from 'vitest';
import { entryLets, fileRightsMask, READ_AND_EXECUTE_MASK } from '../private-folder';

describe('entryLets: an entry lets read, change, or nothing @cap:installer-et-demarrer/moteur', () => {
  const rows: [string, string, 'nothing' | 'read' | 'change'][] = [
    // Read and execute, as Windows writes it: hex, or the file letters.
    ['A', '0x1200a9', 'read'],
    ['A', 'FR', 'read'],
    ['A', 'FX', 'read'],
    ['A', 'GR', 'read'],
    ['A', 'GX', 'read'],
    ['A', 'GRGX', 'read'],
    ['A', 'RC', 'read'],
    ['A', '0x100000', 'read'],
    // Modify, full control, write: change.
    ['A', '0x1301bf', 'change'],
    ['A', 'FA', 'change'],
    ['A', 'GA', 'change'],
    ['A', 'GW', 'change'],
    ['A', 'FW', 'change'],
    ['A', '0x1f01ff', 'change'],
    // The list of rights itself, or the owner: change.
    ['A', 'WD', 'change'],
    ['A', 'WO', 'change'],
    ['A', 'FRWD', 'change'],
    ['A', '0x120089', 'read'],
    ['A', '0x1240089', 'change'],
    // What the root of the system drive gives Authenticated Users (list read
    // on CI Windows): create folders in it, and generic write handed down.
    ['A', 'LC', 'change'],
    ['A', 'SDGXGWGR', 'change'],
    // Not understood: an unknown letter pair, an odd length, nothing.
    ['A', 'ZZ', 'change'],
    ['A', 'FRX', 'change'],
    ['A', '', 'change'],
    ['A', '0xZZ', 'change'],
    // Allow types the reader does not judge (object, callback): change.
    ['OA', 'FR', 'change'],
    ['XA', 'FR', 'change'],
    ['ZA', 'FR', 'change'],
    ['Q', 'FR', 'change'],
    // Deny entries open nothing; an allow entry that grants no right either.
    ['D', 'FA', 'nothing'],
    ['OD', 'FA', 'nothing'],
    ['XD', 'FA', 'nothing'],
    ['A', '0x0', 'nothing'],
  ];
  for (const [type, rights, lets] of rows) {
    it(`(${type};…;${rights || '<empty>'}) lets ${lets}`, () => {
      expect(entryLets(type, rights)).toBe(lets);
    });
  }

  it('generic rights are read as the file rights they stand for', () => {
    expect(fileRightsMask('GR')).toBe(0x120089);
    expect(fileRightsMask('GX')).toBe(0x1200a0);
    expect(fileRightsMask('GW')).toBe(0x120116);
    expect(fileRightsMask('GA')).toBe(0x1f01ff);
    expect(fileRightsMask('0x80000000')).toBe(0x120089);
    expect(fileRightsMask('GRGX')).toBe(READ_AND_EXECUTE_MASK);
  });

  it('a field it does not understand has no mask, never a guessed one', () => {
    expect(fileRightsMask('ZZ')).toBeNull();
    expect(fileRightsMask('')).toBeNull();
    expect(fileRightsMask('KR')).toBeNull();
  });
});
