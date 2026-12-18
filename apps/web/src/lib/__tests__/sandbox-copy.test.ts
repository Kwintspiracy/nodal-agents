// sandbox-copy.test.ts — les phrases du bac à sable (#876), et surtout celle
// du bandeau permanent : il parle tant que le bac à sable est coupé,
// indisponible, ou que son état n'a pas pu être lu ; il ne se tait que quand
// le runner dit qu'il confine.

import { describe, it, expect } from 'vitest';
import type { SandboxState } from '@nodal-agents/shared';
import {
  broadFolderWords,
  folderTag,
  limitWords,
  limitsToggleWords,
  outsideSandboxWords,
  perimeterWords,
  sandboxBannerWords,
  splitFolder,
  stateCardWords,
  unavailableWords,
} from '../sandbox-copy.ts';

const state = (over: Partial<SandboxState>): SandboxState => ({
  platform: 'win32',
  status: { state: 'available', backend: 'mxc-processcontainer' },
  enabled: true,
  allowedFolders: [],
  agentFolders: [],
  agentsWithoutFolder: [],
  writableFolderCount: 0,
  sharedFolder: null,
  readRefused: [],
  network: { deniedPorts: [] },
  ...over,
});

describe('sandboxBannerWords @cap:executer-une-commande/ecran', () => {
  it('silent only when the runner says the sandbox confines', () => {
    expect(sandboxBannerWords(state({}))).toBeNull();
  });

  it('speaks while it is off, unavailable, not on this system, or unread', () => {
    expect(sandboxBannerWords(state({ enabled: false }))).toBe(
      'The sandbox is off for this workspace. Commands run without confinement.',
    );
    expect(
      sandboxBannerWords(
        state({ status: { state: 'unavailable', code: 'SANDBOX_SELF_TEST_FAILED', reason: 'x' } }),
      ),
    ).toBe(
      'The sandbox is unavailable: its self-test failed on this machine. Commands run without confinement.',
    );
    expect(
      sandboxBannerWords(
        state({ status: { state: 'unavailable', code: 'SANDBOX_NOT_IMPLEMENTED', reason: 'x' } }),
      ),
    ).toBe('The sandbox is not available on this system yet. Commands run without confinement.');
    expect(sandboxBannerWords(null)).toBe(
      'The sandbox state could not be read. Commands may run without confinement.',
    );
  });

  it.each([
    [
      'SANDBOX_EGRESS_OPEN',
      "Commands can reach the internet directly, without Nodal's proxy. This computer's container filter does not hold.",
    ],
    [
      'SANDBOX_EGRESS_UNVERIFIED',
      'Nodal could not check that commands are kept off the internet. This computer may have been offline when Nodal started. Restart Nodal to check again.',
    ],
    [
      'SANDBOX_NODAL_SECRETS_READABLE',
      "Commands can read Nodal's keys on this computer. With them, a command could act as Nodal.",
    ],
    [
      'SANDBOX_NODAL_SECRETS_UNVERIFIED',
      'Nodal could not check that commands cannot read its keys. Restart Nodal to check again.',
    ],
    [
      'SANDBOX_DATABASE_PASSWORD_KNOWN',
      "Nodal's database still uses the password it was installed with. A command could use it to read the database. Restart Nodal to change it.",
    ],
    [
      'SANDBOX_DATABASE_PASSWORD_UNVERIFIED',
      'Nodal could not check whether its database still uses the password it was installed with. Restart Nodal to check again.',
    ],
  ] as const)(
    'a weakness the probe measured is a known limit with its words, never an unavailable sandbox: %s (#1243)',
    (code, words) => {
      expect(limitWords(`${code}: what the probe saw`)).toEqual({
        code,
        words,
        detail: 'what the probe saw',
      });
      // Not a reason for the sandbox to be unavailable: the banner has no words of its own for it.
      expect(unavailableWords(code)).toBe(code);
      // An active sandbox with that weakness still confines, and the banner says the weakness.
      expect(
        sandboxBannerWords(
          state({
            status: {
              state: 'available',
              backend: 'mxc-processcontainer',
              limits: [`${code}: x`, 'SANDBOX_NETWORK_LOCAL_OPEN: y'],
            },
          }),
        ),
      ).toBe(`The sandbox is on, with a weakness on this computer. ${words} See Sandbox settings.`);
    },
  );

  it('two weaknesses: the banner gives their number; limits of operation only: no banner (#1243)', () => {
    const active = (limits: string[]): SandboxState =>
      state({ status: { state: 'available', backend: 'mxc-processcontainer', limits } });
    expect(
      sandboxBannerWords(
        active([
          'SANDBOX_EGRESS_UNVERIFIED: x',
          'SANDBOX_DATABASE_PASSWORD_KNOWN: y',
          'SANDBOX_NETWORK_SERVER_SAME_JOB: z',
        ]),
      ),
    ).toBe('The sandbox is on, with 2 weaknesses on this computer. See Sandbox settings.');
    expect(
      sandboxBannerWords(
        active([
          'SANDBOX_DATA_DIR_NEW_CHILD: a',
          'SANDBOX_NETWORK_LOCAL_OPEN: b',
          'SANDBOX_NETWORK_INTERNET_PROXY_ONLY: c',
          'SANDBOX_NETWORK_SERVER_SAME_JOB: d',
          'SANDBOX_NETWORK_SERVER_UNVERIFIED: e',
        ]),
      ),
    ).toBeNull();
    // Turned off by the user: the banner says that, whatever the probe found.
    expect(
      sandboxBannerWords(
        state({
          enabled: false,
          status: {
            state: 'available',
            backend: 'mxc-processcontainer',
            limits: ['SANDBOX_EGRESS_OPEN: x'],
          },
        }),
      ),
    ).toBe('The sandbox is off for this workspace. Commands run without confinement.');
  });

  it('the toggle of the limits counts the weaknesses among them (#1243)', () => {
    expect(
      limitsToggleWords(['SANDBOX_NETWORK_LOCAL_OPEN: a', 'SANDBOX_DATA_DIR_NEW_CHILD: b']),
    ).toBe('2 known limits');
    expect(limitsToggleWords(['SANDBOX_NETWORK_LOCAL_OPEN: a'])).toBe('1 known limit');
    expect(
      limitsToggleWords([
        'SANDBOX_EGRESS_OPEN: x',
        'SANDBOX_NETWORK_LOCAL_OPEN: a',
        'SANDBOX_DATA_DIR_NEW_CHILD: b',
      ]),
    ).toBe('3 known limits, 1 weakness');
    expect(
      limitsToggleWords(['SANDBOX_EGRESS_OPEN: x', 'SANDBOX_NODAL_SECRETS_UNVERIFIED: y']),
    ).toBe('2 known limits, 2 weaknesses');
  });

  it('the network limits say what the engine applies: this machine open, the internet through the proxy, a server for its own run (#1243)', () => {
    expect(limitWords('SANDBOX_NETWORK_LOCAL_OPEN: what the backend said')).toEqual({
      code: 'SANDBOX_NETWORK_LOCAL_OPEN',
      words:
        "Commands reach every service on this computer, Nodal's too. Without Nodal's key, they can only ask to pair a device, which waits for you.",
      detail: 'what the backend said',
    });
    expect(limitWords('SANDBOX_NETWORK_INTERNET_PROXY_ONLY: x').words).toBe(
      'The internet is reached over HTTP and HTTPS only, through the sandbox proxy named in HTTPS_PROXY. A program that ignores that variable must be given the proxy.',
    );
    // Measured at start, where this computer refuses the connection (#1243).
    expect(limitWords('SANDBOX_NETWORK_SERVER_SAME_JOB: x').words).toBe(
      'A server started by a command cannot be opened from your browser on this computer. Later commands of the same run can reach it.',
    );
    expect(limitWords('SANDBOX_NETWORK_SERVER_UNVERIFIED: x').words).toBe(
      'Nodal could not check whether a server started by a command can be opened from your browser. Restart Nodal to check again.',
    );
    // They no longer hold, so this version no longer describes them.
    for (const gone of [
      'SANDBOX_NETWORK_RAW_TCP_LOCAL',
      'SANDBOX_NETWORK_SERVER_UNREACHABLE',
      'SANDBOX_NETWORK_SHARED_LOOPBACK',
    ]) {
      expect(limitWords(`${gone}: x`).words).toBe(
        'This version of Nodal does not describe this limit yet.',
      );
    }
  });

  it("the network card says the internet goes through Nodal's proxy, local services are reachable, Nodal's own ports require its key", () => {
    expect(perimeterWords(state({ network: { deniedPorts: [3000] } })).network).toEqual({
      value: 'Internet via proxy',
      subtle:
        "Internet over HTTP and HTTPS, through Nodal's proxy. Local services on this computer are reachable. Nodal's own ports require its key:",
      tone: 'default',
    });
    expect(
      perimeterWords(state({ network: { code: 'SANDBOX_NODAL_PORTS_UNKNOWN', reason: 'x' } }))
        .network,
    ).toEqual({
      value: 'Internet via proxy',
      subtle:
        "Internet over HTTP and HTTPS, through Nodal's proxy. Local services on this computer are reachable. Nodal's own ports are unknown.",
      tone: 'warn',
    });
  });

  it('a weakness rewrites the line of the perimeter it contradicts: the measured state, its words, never the promise (#1243)', () => {
    const active = (limits: string[]): SandboxState =>
      state({
        status: { state: 'available', backend: 'mxc-processcontainer', limits },
        network: { deniedPorts: [3000] },
      });
    const held = perimeterWords(active(['SANDBOX_NETWORK_LOCAL_OPEN: x']));
    expect(held.read).toEqual({
      value: "Nodal's data",
      subtle: 'Its keys, settings and database.',
      tone: 'default',
    });
    const notHeld = perimeterWords(
      active(['SANDBOX_EGRESS_OPEN: a', 'SANDBOX_NODAL_SECRETS_READABLE: b']),
    );
    expect(notHeld.read).toEqual({
      value: 'Nothing',
      subtle:
        "Commands can read Nodal's keys on this computer. With them, a command could act as Nodal.",
      tone: 'warn',
    });
    expect(notHeld.network).toEqual({
      value: 'Direct internet',
      subtle:
        "Commands can reach the internet directly, without Nodal's proxy. This computer's container filter does not hold. Local services on this computer are reachable. Nodal's own ports require its key:",
      tone: 'warn',
    });
    const unchecked = perimeterWords(
      active(['SANDBOX_EGRESS_UNVERIFIED: a', 'SANDBOX_DATABASE_PASSWORD_UNVERIFIED: b']),
    );
    expect(unchecked.network.value).toBe('Not checked');
    expect(unchecked.read).toEqual({
      value: 'Not checked',
      subtle:
        'Nodal could not check whether its database still uses the password it was installed with. Restart Nodal to check again.',
      tone: 'warn',
    });
    // One not held among the read ones: the line says not held, with every finding.
    const both = perimeterWords(
      active(['SANDBOX_NODAL_SECRETS_UNVERIFIED: a', 'SANDBOX_DATABASE_PASSWORD_KNOWN: b']),
    ).read;
    expect(both.value).toBe('Nothing');
    expect(both.subtle).toBe(
      "Nodal could not check that commands cannot read its keys. Restart Nodal to check again. Nodal's database still uses the password it was installed with. A command could use it to read the database. Restart Nodal to change it.",
    );
  });

  it('a probe that did not finish: unavailable, said like every unavailable state, by the same words (#1243)', () => {
    const timedOut = state({
      status: { state: 'unavailable', code: 'SANDBOX_PROBE_TIMEOUT', reason: 'x' },
    });
    expect(sandboxBannerWords(timedOut)).toBe(
      'The sandbox is unavailable: its check did not finish in time when Nodal started; restart Nodal to check again. Commands run without confinement.',
    );
    expect(stateCardWords(timedOut).body).toBe(
      'Its check did not finish in time when Nodal started; restart Nodal to check again. Commands run without confinement until it works again.',
    );
  });

  it('a limit code this version does not know is a weakness: the banner speaks (#1243)', () => {
    expect(
      sandboxBannerWords(
        state({
          status: {
            state: 'available',
            backend: 'mxc-processcontainer',
            limits: ['SANDBOX_SOMETHING_NEW: x', 'SANDBOX_NETWORK_LOCAL_OPEN: y'],
          },
        }),
      ),
    ).toBe(
      'The sandbox is on, with a weakness on this computer. This version of Nodal does not describe this limit yet. See Sandbox settings.',
    );
    expect(limitsToggleWords(['SANDBOX_SOMETHING_NEW: x'])).toBe('1 known limit, 1 weakness');
  });

  it('a code it does not know is shown as it is, never replaced by a made-up sentence', () => {
    expect(unavailableWords('SANDBOX_SOMETHING_NEW')).toBe('SANDBOX_SOMETHING_NEW');
    // Le texte du backend reste un diagnostic : jamais la phrase affichée.
    expect(limitWords('SANDBOX_LIMIT_NEW: what the backend said')).toEqual({
      code: 'SANDBOX_LIMIT_NEW',
      words: 'This version of Nodal does not describe this limit yet.',
      detail: 'what the backend said',
    });
  });
});

describe('the words of the sandbox section @cap:executer-une-commande/ecran', () => {
  it('splits a folder into its name and its parent, a volume root being its own name, on any system', () => {
    expect(splitFolder('C:\\Users\\me\\.nodalai\\tool-cache')).toEqual({
      name: 'tool-cache',
      parent: 'C:\\Users\\me\\.nodalai\\',
    });
    expect(splitFolder('/home/me/models/')).toEqual({ name: 'models', parent: '/home/me/' });
    expect(splitFolder('C:\\')).toEqual({ name: 'C:\\', parent: '' });
    expect(splitFolder('/')).toEqual({ name: '/', parent: '' });
    expect(splitFolder('D:\\Dev')).toEqual({ name: 'Dev', parent: 'D:\\' });
  });

  it('tags a folder by where it comes from, or by why it does not apply', () => {
    expect(folderTag({ source: 'tool-cache', state: 'allowed' })).toEqual({
      label: 'Nodal',
      variant: 'neutral',
    });
    expect(folderTag({ source: 'docker', state: 'allowed' })).toEqual({
      label: 'Found · Docker',
      variant: 'info',
    });
    expect(folderTag({ source: 'docker', state: 'removed' }).variant).toBe('neutral');
    expect(folderTag({ source: 'user', state: 'allowed' }).label).toBe('Added by you');
    expect(folderTag({ source: 'user', state: 'missing' })).toEqual({
      label: 'Not found, skipped',
      variant: 'warn',
    });
  });

  it('the perimeter counts what the runner counted, in warn only when the user turned it off', () => {
    expect(perimeterWords(state({ writableFolderCount: 1 })).write.value).toBe('1 folder');
    expect(perimeterWords(state({ writableFolderCount: 9 })).write.value).toBe('9 folders');
    expect(perimeterWords(state({ enabled: false })).write).toEqual({
      value: 'Anywhere',
      subtle: 'Everything your Windows account can write.',
      tone: 'warn',
    });
    const linux = state({
      platform: 'linux',
      status: { state: 'unavailable', code: 'SANDBOX_NOT_IMPLEMENTED', reason: 'x' },
    });
    expect(perimeterWords(linux).write.tone).toBe('default');
    expect(stateCardWords(linux).title).toBe('Not available on Linux yet');
  });

  it('a volume root names the system it belongs to', () => {
    expect(broadFolderWords({ kind: 'volume-root', nodalData: [] }, '/', 'linux')).toEqual({
      title: 'Allow all of / ?',
      message:
        'Commands of every agent in this workspace could write anywhere on this drive, Linux and your programs included.',
      confirm: 'Allow /',
    });
  });

  it('a folder that holds the home folder or Nodal data names them, and the known limit on the data', () => {
    expect(
      broadFolderWords(
        { kind: 'holds-home', nodalData: ['C:\Users\q\.nodalai'] },
        'C:\Users',
        'win32',
      ),
    ).toEqual({
      title: 'Allow all of C:\Users ?',
      message:
        "Commands of every agent in this workspace could write anywhere in C:\Users, your home folder included. It holds Nodal's data, in C:\Users\q\.nodalai. Commands could add new files there. What is already there stays refused.",
      confirm: 'Allow C:\Users',
    });
    expect(
      broadFolderWords(
        { kind: 'holds-nodal-data', nodalData: ['/srv/nodal/a', '/srv/nodal/b'] },
        '/srv/nodal',
        'linux',
      ).message,
    ).toBe(
      "Commands of every agent in this workspace could write anywhere in /srv/nodal. It holds Nodal's data, in /srv/nodal/a and /srv/nodal/b. Commands could add new files there. What is already there stays refused.",
    );
    expect(
      broadFolderWords({ kind: 'home', nodalData: ['/home/q/.nodalai'] }, '/home/q', 'linux'),
    ).toEqual({
      title: 'Allow your whole home folder?',
      message:
        "Commands of every agent in this workspace could write anywhere in /home/q, your documents included. It holds Nodal's data, in /home/q/.nodalai. Commands could add new files there. What is already there stays refused.",
      confirm: 'Allow',
    });
    for (const kind of ['volume-root', 'home', 'holds-home', 'holds-nodal-data'] as const) {
      const words = broadFolderWords({ kind, nodalData: ['X'] }, 'P', 'win32');
      expect(`${words.title} ${words.message} ${words.confirm}`).not.toContain('—');
    }
  });

  it('an agent outside the sandbox is named by the runtime label; an unknown runtime is never called confined', () => {
    expect(outsideSandboxWords({ name: 'A', runtime: 'nodal', commands: 'sandbox' })).toBeNull();
    expect(outsideSandboxWords({ name: 'B', runtime: 'codex', commands: 'outside' })).toBe(
      "B runs on Codex. Its commands run outside Nodal's sandbox.",
    );
    expect(outsideSandboxWords({ name: 'C', runtime: 'later', commands: 'unknown' })).toBe(
      'C runs on later, which this version does not know. Its commands are not confined by Nodal.',
    );
  });
});
