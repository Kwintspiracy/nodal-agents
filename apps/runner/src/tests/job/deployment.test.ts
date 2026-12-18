// deployment.test.ts — unit tests for getDeploymentContext.
//
// Key guarantee tested: the helper does NOT throw when DATABASE_URL and
// other runner env vars are absent — it reads process.env directly, not
// the env proxy which would throw on first access without full config.
//
// House rule: assert REAL returned values, not call counts.

import { describe, it, expect, afterEach } from 'vitest';
import { getDeploymentContext as deploymentOf } from '../../job/deployment.ts';
import { createSandbox, type Sandbox, type SandboxStatus } from '@nodal-agents/sandbox';

/** A sandbox whose probe gives `status`, never a real one. */
function sandboxGiving(status: SandboxStatus): Sandbox {
  return createSandbox(
    {
      probe: () => Promise.resolve(status),
      release: () => Promise.resolve(),
      openContainer: () => Promise.reject(new Error('not used')),
    },
    { log: () => undefined },
  );
}
const NO_SANDBOX = createSandbox(null, { platform: 'aix', log: () => undefined });
const getDeploymentContext = (
  db: Parameters<typeof deploymentOf>[0],
  entityId?: string,
): ReturnType<typeof deploymentOf> => deploymentOf(db, entityId, NO_SANDBOX);

// Fake DB that returns a fixed install_notes value. `where()` needs to
// support BOTH call shapes used by getDeploymentContext: entity_settings
// reads chain `.limit(n)`, the entities-timezone read chains `.catch(fn)`
// directly on the (unresolved) query — so `where()` returns a real Promise
// (thenable/catchable) with a `.limit` method attached to it.
function makeFakeDb(installNotes = ''): Parameters<typeof deploymentOf>[0] {
  return {
    select: () => {
      // `where()` doit supporter les DEUX formes d'appel de
      // getDeploymentContext : entity_settings enchaîne `.limit(n)`, la lecture
      // du fuseau enchaîne `.catch(fn)` directement sur la requête non résolue.
      // D'où une vraie Promise (thenable/catchable) portant un `.limit`.
      const where = () => {
        const promise = Promise.resolve([]) as Promise<unknown[]> & { limit?: unknown };
        promise.limit = () => Promise.resolve(installNotes ? [{ value: installNotes }] : []);
        return promise;
      };
      // `innerJoin` / `leftJoin` : la liste des projets de code joint des
      // tables. Le mock les ignorait, et l'absence passait inaperçue parce que
      // le module avalait le TypeError et rendait une liste vide. Il ne l'avale
      // plus — un mock qui ment sur la forme du client fait désormais échouer
      // le test, ce qui est le but d'un mock. `leftJoin` depuis #143 : la liste
      // lit le REGISTRE et l'agent responsable de chaque projet déclaré.
      const joins = (): Record<string, unknown> => ({
        where,
        innerJoin: joins,
        leftJoin: joins,
      });
      const from = joins;
      return { from };
    },
    insert: () => ({
      values: () => ({
        onConflictDoUpdate: () => Promise.resolve(),
      }),
    }),
  } as unknown as Parameters<typeof deploymentOf>[0];
}

const originalEnv = { ...process.env };

afterEach(() => {
  // Restore env after each test
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  Object.assign(process.env, originalEnv);
});

describe('getDeploymentContext', () => {
  // #454 — the version the launcher passes (NODAL_VERSION, read from the
  // installed package) reaches the Runtime block; absent, it stays absent.
  it('carries the NODAL_VERSION the launcher passes, and nothing when there is none', async () => {
    for (const v of ['0.9.3', '2.0.0-beta.1']) {
      process.env['NODAL_VERSION'] = v;
      expect((await getDeploymentContext(makeFakeDb())).version).toBe(v);
    }
    delete process.env['NODAL_VERSION'];
    expect((await getDeploymentContext(makeFakeDb())).version).toBeUndefined();
  });

  it('returns loopback when BIND is absent', async () => {
    delete process.env['BIND'];
    const ctx = await getDeploymentContext(makeFakeDb());
    expect(ctx.networkMode).toBe('loopback');
  });

  it('returns loopback when BIND is 127.0.0.1', async () => {
    process.env['BIND'] = '127.0.0.1';
    const ctx = await getDeploymentContext(makeFakeDb());
    expect(ctx.networkMode).toBe('loopback');
  });

  it('returns lan when BIND is 0.0.0.0', async () => {
    process.env['BIND'] = '0.0.0.0';
    const ctx = await getDeploymentContext(makeFakeDb());
    expect(ctx.networkMode).toBe('lan');
  });

  it('returns lan when BIND is ::', async () => {
    process.env['BIND'] = '::';
    const ctx = await getDeploymentContext(makeFakeDb());
    expect(ctx.networkMode).toBe('lan');
  });

  it('os is a non-empty string', async () => {
    delete process.env['BIND'];
    const ctx = await getDeploymentContext(makeFakeDb());
    expect(typeof ctx.os).toBe('string');
    expect(ctx.os.length).toBeGreaterThan(0);
  });

  it('authMode defaults to local-trust when AUTH_MODE absent', async () => {
    delete process.env['AUTH_MODE'];
    const ctx = await getDeploymentContext(makeFakeDb());
    expect(ctx.authMode).toBe('local-trust');
  });

  it('authMode reflects AUTH_MODE env var', async () => {
    process.env['AUTH_MODE'] = 'local-auth';
    const ctx = await getDeploymentContext(makeFakeDb());
    expect(ctx.authMode).toBe('local-auth');
  });

  it('installNotes from DB when set and an entityId is given', async () => {
    delete process.env['BIND'];
    const ctx = await getDeploymentContext(makeFakeDb('ComfyUI runs on :8188'), 'entity-a');
    expect(ctx.installNotes).toBe('ComfyUI runs on :8188');
  });

  it('installNotes absent from result when DB returns empty', async () => {
    delete process.env['BIND'];
    const ctx = await getDeploymentContext(makeFakeDb(''), 'entity-a');
    // Empty string → not included in result (or installNotes is falsy)
    expect(ctx.installNotes === '' || ctx.installNotes === undefined).toBe(true);
  });

  it('M-2: installNotes is omitted (never a cross-entity fallback) when no entityId is given', async () => {
    delete process.env['BIND'];
    // Even though the fake DB WOULD return a value for any query, no entityId
    // means no isolation boundary to scope the read to — omit rather than
    // risk leaking another entity's notes.
    const ctx = await getDeploymentContext(makeFakeDb('ComfyUI runs on :8188'));
    expect(ctx.installNotes).toBeUndefined();
  });

  it('CRITICAL: does NOT throw when DATABASE_URL is absent (proxy-bypass guarantee)', async () => {
    // Delete DATABASE_URL — the env proxy would throw on first access.
    // getDeploymentContext must bypass it and succeed.
    const saved = process.env['DATABASE_URL'];
    delete process.env['DATABASE_URL'];
    delete process.env['BIND'];

    let threw = false;
    try {
      await getDeploymentContext(makeFakeDb());
    } catch {
      threw = true;
    }

    // Restore
    if (saved !== undefined) process.env['DATABASE_URL'] = saved;

    expect(threw).toBe(false);
  });

  it('lanAddresses is present when networkMode is lan', async () => {
    process.env['BIND'] = '0.0.0.0';
    const ctx = await getDeploymentContext(makeFakeDb());
    expect(ctx.networkMode).toBe('lan');
    // lanAddresses should exist (may be empty array if no LAN iface in CI)
    expect(Array.isArray(ctx.lanAddresses)).toBe(true);
  });

  it('lanAddresses is absent when networkMode is loopback', async () => {
    process.env['BIND'] = '127.0.0.1';
    const ctx = await getDeploymentContext(makeFakeDb());
    expect(ctx.lanAddresses).toBeUndefined();
  });
});

describe('getDeploymentContext — the sandbox limits, read from the status the shell engine uses (#1243)', () => {
  it('available: the CODES of its limits, in order, never their detail', async () => {
    const ctx = await deploymentOf(
      makeFakeDb(),
      undefined,
      sandboxGiving({
        state: 'available',
        backend: 'fake',
        limits: [
          'SANDBOX_NETWORK_LOCAL_OPEN: detail',
          'SANDBOX_NETWORK_SERVER_SAME_JOB: a connection from this machine got ETIMEDOUT',
        ],
      }),
    );
    expect(ctx.sandboxLimits).toEqual([
      'SANDBOX_NETWORK_LOCAL_OPEN',
      'SANDBOX_NETWORK_SERVER_SAME_JOB',
    ]);
  });

  it('a probe that never ends: the turn still builds its context, at the deadline, with no sandbox limit', async () => {
    const hanging = createSandbox(
      {
        probe: () => new Promise<SandboxStatus>(() => undefined),
        release: () => Promise.resolve(),
        openContainer: () => Promise.reject(new Error('not used')),
      },
      { log: () => undefined, deadlineMs: 100 },
    );
    const ctx = await deploymentOf(makeFakeDb(), undefined, hanging);
    expect(ctx.sandboxLimits).toBeUndefined();
    expect(await hanging.status()).toMatchObject({ code: 'SANDBOX_PROBE_TIMEOUT' });
  });

  it('available with no limit, or unavailable: no sandbox limit in the context', async () => {
    for (const sandbox of [
      sandboxGiving({ state: 'available', backend: 'fake' }),
      sandboxGiving({ state: 'unavailable', code: 'SANDBOX_PROXY_UNREACHABLE', reason: 'x' }),
      NO_SANDBOX,
    ]) {
      expect((await deploymentOf(makeFakeDb(), undefined, sandbox)).sandboxLimits).toBeUndefined();
    }
  });
});
